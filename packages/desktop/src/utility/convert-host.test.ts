import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { carriedHoldDetail } from '@inkeep/openknowledge-core/desktop-bridge';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import * as daemon from '@inkeep/openknowledge-daemon';
import * as local from '@inkeep/openknowledge-local-brain';
import * as named from '@inkeep/openknowledge-node-sqlite-host/cloud-conversion';
import * as receipt from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import {
  type BrainImportBatch,
  currentMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import * as records from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import * as binding from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import type { ConvertExportSummary } from '../shared/convert-host-protocol.ts';
import { handleConvertHostRequest } from './convert-host.ts';

const made: string[] = [];

afterEach(async () => {
  for (const directory of made.splice(0)) await rm(directory, { recursive: true, force: true });
});

test('an app-only export writes each page that moves as a read-only file into the export folder and lists it for upload', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'ok-convert-host-'));
  made.push(outDir);
  const bytes = new TextEncoder().encode('# Big\n');
  const exported: Awaited<ReturnType<typeof named.exportNamedBrainForCloud>> = {
    localBrainId: 'local-project',
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [
      { relPath: 'notes/big.md', bytes, sha256: 'e'.repeat(64), contentType: 'text/markdown' },
    ],
    settings: {},
  };

  const summary = await handleConvertHostRequest(
    {
      modules: {
        local,
        daemon,
        receipt,
        records,
        binding,
        named: { ...named, exportNamedBrainForCloud: async () => exported },
      },
      nativeBindingRoot: undefined,
    },
    {
      kind: 'export',
      project: {
        kind: 'app-only',
        projectDir: join(outDir, 'notes'),
        contentDir: null,
        name: 'notes',
      },
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: false, settings: true },
      outDir,
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    },
  );

  const absPath = join(outDir, 'attachments', '000000');
  expect(summary).toMatchObject({
    attachments: [
      {
        relPath: 'notes/big.md',
        absPath,
        size: bytes.byteLength,
        sha256: 'e'.repeat(64),
        contentType: 'text/markdown',
      },
    ],
    seedFile: null,
  });
  expect(new Uint8Array(await readFile(absPath))).toEqual(bytes);
});

const LOCAL_OWNER = 'local-11111111-1111-4111-8111-111111111111';
const FOLDER_ID = '11111111-1111-4111-8111-111111111111';

test('an export writes its batches as import records to files numbered from 1, in the order they are sent, and the expected receipt reads them back as the brain’s own rows', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'ok-convert-host-'));
  made.push(outDir);
  const batches: BrainImportBatch[] = [
    {
      formatVersion: 1,
      table: 'principals',
      rows: [
        {
          principal_id: LOCAL_OWNER,
          display_name: 'Me',
          display_email: 'me@example.com',
          source: 'git-config',
          created_at: 1,
        },
      ],
    },
    {
      formatVersion: 1,
      table: 'folders',
      rows: [
        {
          folder_id: FOLDER_ID,
          brain_id: 'local-brain',
          parent_folder_id: null,
          name: 'Imported',
          name_fold: 'imported',
          sort_key: { b64: 'AQI=' },
          sort_unicode_key: null,
          sort_upper_rank: 3,
          sort_lower_rank: null,
          content_modified_at: 1_796_117_400_000,
          deleted_at: null,
          restorable_until: null,
          created_at: 1_796_117_400_000,
          updated_at: 1_796_117_460_000,
        },
      ],
    },
  ];
  const migration = currentMigrationTag();
  const manifest = {
    formatVersion: 1 as const,
    migrationTag: migration.tag,
    migrationCount: migration.count,
    ownerLocalIds: [LOCAL_OWNER],
    counts: { principals: 1, folders: 1 },
    batches: batches.length,
  };
  const exported: Awaited<ReturnType<typeof named.exportNamedBrainForCloud>> = {
    localBrainId: 'local-project',
    manifest,
    batches,
    attachments: [],
    settings: {},
  };
  const context = {
    modules: {
      local,
      daemon,
      receipt,
      records,
      binding,
      named: { ...named, exportNamedBrainForCloud: async () => exported },
    },
    nativeBindingRoot: undefined,
  };

  const summary = await handleConvertHostRequest(context, {
    kind: 'export',
    project: {
      kind: 'app-only',
      projectDir: join(outDir, 'notes'),
      contentDir: null,
      name: 'notes',
    },
    ownerLocalIds: [LOCAL_OWNER],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir,
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  });

  if (!('batchFiles' in summary)) throw new Error('expected an export summary');
  expect(summary.batchFiles).toEqual([
    join(outDir, 'batch-000001.json'),
    join(outDir, 'batch-000002.json'),
  ]);
  expect(JSON.parse(await readFile(summary.manifestFile, 'utf8'))).toEqual({
    formatVersion: 3,
    migrationTag: migration.tag,
    migrationCount: migration.count,
    ownerLocalIds: [LOCAL_OWNER],
    counts: { principal: 1, folder: 1 },
    batches: 2,
  });
  expect(
    await Promise.all(
      summary.batchFiles.map(async (file) => JSON.parse(await readFile(file, 'utf8'))),
    ),
  ).toEqual([
    { kind: 'principal', records: [{ id: LOCAL_OWNER, displayName: 'Me' }] },
    {
      kind: 'folder',
      records: [
        {
          id: FOLDER_ID,
          parentFolderId: null,
          name: 'Imported',
          nameFold: 'imported',
          sortKey: 'AQI=',
          sortUnicodeKey: null,
          sortUpperRank: 3,
          sortLowerRank: null,
          contentModifiedAt: '2026-12-01T09:30:00.000Z',
          createdAt: '2026-12-01T09:30:00.000Z',
          updatedAt: '2026-12-01T09:31:00.000Z',
        },
      ],
    },
  ]);

  const ownerSubject = 'CloudOwner000000000000000000AbCd';
  expect(
    await handleConvertHostRequest(context, {
      kind: 'expected-receipt',
      manifestFile: summary.manifestFile,
      batchFiles: summary.batchFiles,
      ownerSubject,
    }),
  ).toEqual(await receipt.computeExpectedImportReceipt(manifest, batches, { ownerSubject }));
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

test('a folder export reports the bytes its pages take and the bytes of its attachments, counting two attachments with the same content once, and leaves them out of the manifest it sends', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-sizes-')));
  made.push(root);
  const folder = join(root, 'handbook');
  const stateRoot = join(root, 'state');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'media'));
  await mkdir(stateRoot);
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'guide.md'), '# Guide\n\nRead me.\n');
  await writeFile(join(folder, 'media/first.png'), PNG);
  await writeFile(join(folder, 'media/copy.png'), PNG);
  const runtime = await local.openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  await runtime.close();

  const summary = await handleConvertHostRequest(
    {
      modules: { local, daemon, receipt, records, binding, named },
      nativeBindingRoot: undefined,
      stateRoot,
    },
    {
      kind: 'export',
      project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: true, settings: true },
      outDir: join(root, 'out'),
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    },
  );

  if (!('manifestFile' in summary)) throw new Error('expected an export summary');
  expect(summary.attachments.map(({ relPath, size }) => ({ relPath, size }))).toEqual([
    { relPath: 'media/copy.png', size: 70 },
    { relPath: 'media/first.png', size: 70 },
  ]);
  expect(summary.storageBytes).toEqual({ documentStorage: 25, assetStorage: 70 });
  expect(Object.keys(JSON.parse(await readFile(summary.manifestFile, 'utf8')))).toEqual([
    'formatVersion',
    'migrationTag',
    'migrationCount',
    'ownerLocalIds',
    'counts',
    'batches',
  ]);
});

test.each([
  {
    maxFileBytes: 100 * 1024 * 1024,
    folderSyncFiles: [{ relPath: 'media/film.png', size: 21 * 1024 * 1024 }],
    localOnlyAttachments: [],
    assetStorage: 70 + 21 * 1024 * 1024,
  },
  {
    maxFileBytes: 20 * 1024 * 1024,
    folderSyncFiles: [],
    localOnlyAttachments: ['media/film.png'],
    assetStorage: 70,
  },
])(
  'a folder export with a $maxFileBytes byte limit imports a small attachment, and counts a 21 MiB one in the asset storage it checks only when folder sync carries it',
  async ({ maxFileBytes, ...expected }) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-folder-sync-')));
    made.push(root);
    const folder = join(root, 'handbook');
    const stateRoot = join(root, 'state');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await mkdir(join(folder, 'media'));
    await mkdir(stateRoot);
    await writeFile(join(folder, 'note.md'), '# Note\n');
    await writeFile(join(folder, 'media/still.png'), PNG);
    await writeFile(join(folder, 'media/film.png'), PNG);
    await truncate(join(folder, 'media/film.png'), 21 * 1024 * 1024);
    const runtime = await local.openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await runtime.close();

    const summary = (await handleConvertHostRequest(
      {
        modules: { local, daemon, receipt, records, binding, named },
        nativeBindingRoot: undefined,
        stateRoot,
      },
      {
        kind: 'export',
        project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
        ownerLocalIds: [],
        include: { history: true, comments: true, attachments: true, settings: true },
        outDir: join(root, 'out'),
        maxFileBytes,
      },
    )) as ConvertExportSummary;

    expect({
      attachments: summary.attachments.map(({ relPath }) => relPath),
      folderSyncFiles: summary.folderSyncFiles,
      localOnlyAttachments: summary.localOnlyAttachments,
      assetStorage: summary.storageBytes.assetStorage,
    }).toEqual({ attachments: ['media/still.png'], ...expected });
  },
);

test('a folder export carries its links into the seed, which records each one still on disk as already synced', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-links-')));
  made.push(root);
  const folder = join(root, 'handbook');
  await mkdir(join(folder, '.agents/skills'), { recursive: true });
  await mkdir(join(folder, '.claude'));
  await symlink('../.agents/skills', join(folder, '.claude/skills'));
  const exported: Awaited<ReturnType<typeof local.exportLocalBrainForCloud>> = {
    localProjectId: 'local-project',
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [],
    folderSyncFiles: [],
    localOnlyAttachments: [],
    keptAttachments: [],
    seeds: [],
    stranded: [],
    links: [
      { relPath: '.claude/skills', target: '../.agents/skills' },
      { relPath: 'notes', target: 'docs' },
    ],
    settings: {},
    waiting: [],
  };
  const context = {
    modules: {
      local: { ...local, exportLocalBrainForCloud: async () => exported },
      daemon,
      receipt,
      records,
      binding,
      named,
    },
    nativeBindingRoot: undefined,
  };
  const summary = (await handleConvertHostRequest(context, {
    kind: 'export',
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir: join(root, 'out'),
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  })) as { seedFile: string };

  const stateDir = join(root, 'state');
  const seeded = await handleConvertHostRequest(context, {
    kind: 'seed',
    stateDir,
    workspaceId: 'ws-cloud',
    folder,
    attemptId: 'attempt-1',
    seedFile: summary.seedFile,
    localOnly: [],
    keptAttachments: [],
    assets: [],
  });

  expect(seeded).toEqual({
    seededDocuments: 0,
    seededAssets: 0,
    changedDocuments: 0,
    held: [],
    holdsNotCarried: [],
    notConnected: [],
    stranded: [],
  });
  const custody = daemon.CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(
      custody.symlinks.list('ws-cloud').map(({ relPath, target }) => ({ relPath, target })),
    ).toEqual([{ relPath: '.claude/skills', target: '../.agents/skills' }]);
  } finally {
    custody.close();
  }
});

function pageUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

test('a folder export lists what waits and writes each hold and each stranded file into the seed, and the seed carries them to folder sync, reporting the held paths, the holds it could not carry because their files went away, and, by cause, what it could not connect and which stranded files it kept off folder sync', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-convert-host-holds-')));
  made.push(root);
  const folder = join(root, 'handbook');
  await mkdir(folder);
  const pageText = '# Plan\n\nThe page as the brain saved it.\n';
  await writeFile(join(folder, 'plan.md'), '# Plan\n\nThe file on disk says otherwise.\n');
  await writeFile(join(folder, 'kept.md'), pageText);
  const strandedText = '# Plan\n\nThe page as it read before its rename.\n';
  await writeFile(join(folder, 'old-plan.md'), strandedText);
  const encoder = new TextEncoder();
  const seed = (relPath: string, hold?: 'file-changed' | 'disk-change-not-applied') => ({
    relPath,
    documentPath: relPath,
    docId: `doc-${relPath}`,
    replicaUpdate: pageUpdate(pageText),
    baseBytes: encoder.encode(pageText),
    ...(hold === undefined ? {} : { hold }),
  });
  const waiting = [
    { cause: 'disk-change-not-applied', paths: ['gone.md'] },
    { cause: 'file-changed', paths: ['moved-away.md', 'plan.md'] },
    { cause: 'symlink', paths: ['linked.md'] },
  ] as const;
  const exported: local.CloudConversionExport = {
    localProjectId: 'local-project',
    manifest: {
      formatVersion: 1,
      migrationTag: currentMigrationTag().tag,
      migrationCount: currentMigrationTag().count,
      ownerLocalIds: [],
      counts: {},
      batches: 0,
    },
    batches: [],
    attachments: [],
    folderSyncFiles: [],
    localOnlyAttachments: [],
    keptAttachments: [],
    seeds: [
      { ...seed('gone.md', 'disk-change-not-applied'), deletedOnDisk: true },
      seed('kept.md'),
      seed('moved-away.md', 'file-changed'),
      seed('plan.md', 'file-changed'),
      seed('swapped.md'),
    ],
    stranded: [
      { relPath: 'old-plan.md', hold: 'left-at-old-name' },
      { relPath: 'vanished.md', hold: 'file-changed' },
    ],
    links: [],
    settings: {},
    waiting,
  };
  const context = {
    modules: {
      local: { ...local, exportLocalBrainForCloud: async () => exported },
      daemon,
      receipt,
      records,
      binding,
      named,
    },
    nativeBindingRoot: undefined,
  };
  const summary = (await handleConvertHostRequest(context, {
    kind: 'export',
    project: { kind: 'folder', projectDir: folder, contentDir: folder, name: 'handbook' },
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: false, settings: true },
    outDir: join(root, 'out'),
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
  })) as ConvertExportSummary;
  expect(summary.waiting).toEqual(waiting);
  expect(summary.seedDocuments).toBe(5);
  await mkdir(join(folder, 'swapped.md'));

  const stateDir = join(root, 'state');
  const seeded = await handleConvertHostRequest(context, {
    kind: 'seed',
    stateDir,
    workspaceId: 'ws-cloud',
    folder,
    attemptId: 'attempt-1',
    seedFile: summary.seedFile ?? '',
    localOnly: [],
    keptAttachments: [],
    assets: [],
  });

  expect(seeded).toEqual({
    seededDocuments: 2,
    seededAssets: 0,
    changedDocuments: 1,
    held: ['gone.md', 'plan.md'],
    holdsNotCarried: ['moved-away.md'],
    notConnected: [{ cause: 'not-a-file', paths: ['swapped.md'] }],
    stranded: [{ cause: 'left-at-old-name', paths: ['old-plan.md'] }],
  });
  const custody = daemon.CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(
      custody
        .allDocStatus('ws-cloud')
        .map(({ relPath, reason, owner, shape, detail }) => ({
          relPath,
          reason,
          owner,
          shape,
          detail,
        }))
        .sort((a, b) => (a.relPath < b.relPath ? -1 : 1)),
    ).toEqual([
      {
        relPath: 'gone.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'delete-modify',
        detail: carriedHoldDetail('disk-change-not-applied'),
      },
      {
        relPath: 'old-plan.md',
        reason: 'conflict',
        owner: 'user',
        shape: expect.any(String),
        detail: carriedHoldDetail('left-at-old-name'),
      },
      {
        relPath: 'plan.md',
        reason: 'conflict',
        owner: 'user',
        shape: 'both-modified',
        detail: carriedHoldDetail('file-changed'),
      },
    ]);
  } finally {
    custody.close();
  }
  expect(await readFile(join(folder, 'plan.md'), 'utf8')).toBe(
    '# Plan\n\nThe file on disk says otherwise.\n',
  );
  expect(await readFile(join(folder, 'old-plan.md'), 'utf8')).toBe(strandedText);
});

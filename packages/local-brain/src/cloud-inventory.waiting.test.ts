import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloudConvertWaitingFileCount } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import {
  liveDocuments,
  openBrainDatabaseForReading,
  preflightDocuments,
} from './cloud-database.ts';
import { type CloudConversionExport, exportLocalBrainForCloud } from './cloud-export.ts';
import { inventoryLocalBrainForCloud } from './cloud-inventory.ts';
import type { LocalFileSyncPass } from './file-sync.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath } from './state-root.ts';

const LONG = (name: string) =>
  `# ${name}\n\n${`Every line of ${name} was written in OpenKnowledge and kept there. `.repeat(3)}\n`;

const WRITTEN_IN_APP = 'Written in OpenKnowledge.\n';

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

const MODE_BITS_BIND = process.platform !== 'win32' && process.getuid?.() !== 0;

let base: string;
let folder: string;
let stateRoot: string;
let brainId: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-review-')));
  folder = join(base, 'notes');
  stateRoot = join(base, 'state');
  await mkdir(folder);
  await mkdir(stateRoot);
  brainId = '';
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

interface Holds {
  readonly publication: Set<string>;
  readonly intake: Set<string>;
}

async function openRuntime(
  holds?: Holds,
  onFileSyncPass?: (pass: LocalFileSyncPass) => Promise<void>,
): Promise<LocalBrainRuntime> {
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
    ...(onFileSyncPass === undefined ? {} : { onFileSyncPass }),
    ...(holds === undefined
      ? {}
      : {
          holdPublication: (relPath: string) => holds.publication.has(relPath),
          holdIntake: (relPath: string) => holds.intake.has(relPath),
        }),
  });
  brainId = runtime.project.projectId;
  onTestFinished(() => runtime.close());
  return runtime;
}

async function writeThroughApp(
  runtime: LocalBrainRuntime,
  documentName: DocumentPath,
  content: string,
): Promise<void> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName,
  } as unknown as LoadPayload);
  try {
    await runtime.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'cloud-review' },
      documentName,
      attribution: { actor: 'agent-cloud-review', session: 'review', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.insert(text.length, content);
      },
    });
  } finally {
    document.destroy();
  }
}

async function openReasons(runtime: LocalBrainRuntime): Promise<string[]> {
  return (
    await runtime.project.db.query<{ reason: string }>(
      'SELECT reason FROM conflict_record WHERE resolved_at IS NULL ORDER BY reason',
    )
  ).rows.map((row) => row.reason);
}

async function recordEditsOnDisk(edits: Readonly<Record<string, string>>): Promise<void> {
  const pages = Object.keys(edits);
  const held: Holds = { publication: new Set(pages), intake: new Set(pages) };
  const runtime = await openRuntime(held);
  await runtime.files.reconcile();
  for (const [page, disk] of Object.entries(edits)) {
    await writeThroughApp(runtime, storedDocumentPath(page), WRITTEN_IN_APP);
    await writeFile(join(folder, page), disk);
  }
  held.publication.clear();
  await runtime.files.reconcile();
  expect((await openReasons(runtime)).filter((reason) => reason === 'external-edit')).toEqual(
    pages.map(() => 'external-edit'),
  );
  await runtime.close();
}

async function renameThroughApp(
  runtime: LocalBrainRuntime,
  from: DocumentPath,
  to: DocumentPath,
): Promise<void> {
  await runtime.storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) throw new Error(`The rename of ${from} was refused: ${plan.reason}`);
      await runtime.storage.transactCanonical((tx) => plan.sql(tx as never));
      plan.settle();
    },
    {
      origin: 'exec',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [{ from, to }],
      renamedFolders: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      attribution: { actor: 'user', session: 'editor', summary: undefined },
    },
  );
}

async function recordHeldRename(
  from: DocumentPath,
  to: DocumentPath,
  onDisk: { readonly path: string; readonly text: string },
): Promise<string[]> {
  const held: Holds = {
    publication: new Set([from, to]),
    intake: new Set([onDisk.path]),
  };
  const runtime = await openRuntime(held);
  await runtime.files.reconcile();
  await renameThroughApp(runtime, from, to);
  await writeFile(join(folder, onDisk.path), onDisk.text);
  held.publication.clear();
  await runtime.files.reconcile();
  const reasons = await openReasons(runtime);
  await runtime.close();
  return reasons;
}

async function recordRows(rows: Readonly<Record<string, string>>): Promise<void> {
  const runtime = await openRuntime();
  await runtime.files.reconcile();
  const before = await openReasons(runtime);
  for (const [page, reason] of Object.entries(rows)) {
    const { rows: mappings } = await runtime.project.db.query<{
      workspace_id: string;
      doc_id: string;
    }>('SELECT workspace_id, doc_id FROM doc_mapping WHERE rel_path = ?', [page]);
    const mapping = mappings[0];
    if (mapping === undefined) throw new Error(`${page} has no file mapping`);
    await runtime.project.db.query(
      'INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text) VALUES (?, ?, ?, ?, ?, ?)',
      [mapping.workspace_id, mapping.doc_id, reason, LONG(page), '', LONG(page)],
    );
  }
  expect(await openReasons(runtime)).toEqual([...before, ...Object.values(rows)].sort());
  await runtime.close();
}

function git(...args: string[]): void {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd: folder,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
      stdio: 'ignore',
    },
  );
}

const GIT_MARKER_TEXT = { MERGE_HEAD: `${'0'.repeat(40)}\n`, 'index.lock': '' } as const;

type GitMarker = keyof typeof GIT_MARKER_TEXT;

async function startGitOperation(marker: GitMarker): Promise<void> {
  git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(folder, '.git', marker), GIT_MARKER_TEXT[marker]);
}

const GIT_BUSY = [
  { marker: 'MERGE_HEAD', refusal: 'FolderSyncPausedError' },
  { marker: 'index.lock', refusal: 'LocalFilesUnsettledError' },
] as const satisfies readonly { marker: GitMarker; refusal: string }[];

async function settleOnce(): Promise<void> {
  const runtime = await openRuntime();
  await runtime.files.reconcile();
  await runtime.close();
}

async function review() {
  return inventoryLocalBrainForCloud({
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [],
  });
}

async function reviewWhileOpen() {
  const open = await openRuntime();
  await open.files.reconcile();
  const reviewed = await review();
  await open.close();
  return reviewed;
}

async function move(): Promise<CloudConversionExport> {
  return exportLocalBrainForCloud({
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [],
    include: { history: true, comments: true, attachments: true, settings: true },
  });
}

async function savedPages(): Promise<Record<string, { text: string; updates: number }>> {
  const db = await openBrainDatabaseForReading(brainDatabasePath(stateRoot, brainId), {});
  try {
    const { pages } = await preflightDocuments(
      db,
      await liveDocuments(db),
      new Set(),
      CLOUD_UPLOAD_LIMITS.maxSize,
    );
    const saved: Record<string, { text: string; updates: number }> = {};
    for (const { document, source } of pages) {
      const { rows } = await db.query<{ n: number }>(
        'SELECT count(*) AS n FROM doc_updates WHERE doc_id = ?',
        [document.docId],
      );
      saved[document.path] = { text: source, updates: Number(rows[0]?.n ?? 0) };
    }
    return saved;
  } finally {
    db.close();
  }
}

async function folderBytes(dir = folder, prefix = ''): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    const relPath = prefix === '' ? name : `${prefix}/${name}`;
    const stat = await lstat(join(dir, name));
    if (stat.isDirectory()) Object.assign(found, await folderBytes(join(dir, name), relPath));
    else if (stat.isSymbolicLink()) found[relPath] = 'link';
    else
      found[relPath] = createHash('sha256')
        .update(await readFile(join(dir, name)))
        .digest('hex');
  }
  return found;
}

function markdownOfBytes(size: number, title: string): string {
  const head = `# ${title}\n\n`;
  return `${head}${'x'.repeat(size - Buffer.byteLength(head) - 1)}\n`;
}

const PAST_THE_PAGE_LIMIT = 600 * 1024;

function seedsOf(exported: CloudConversionExport) {
  return exported.seeds.map((seed) => ({
    relPath: seed.relPath,
    base: new TextDecoder().decode(seed.baseBytes),
    ...(seed.hold === undefined ? {} : { hold: seed.hold }),
    ...(seed.deletedOnDisk === undefined ? {} : { deletedOnDisk: seed.deletedOnDisk }),
  }));
}

function replicaText(update: Uint8Array): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, update);
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

test('an edit saved to a file while the app was closed, on a page with no hold, is taken in by the move as the page newest text with no hold, while a page with an outstanding hold keeps its saved text, history and file and carries the hold', async () => {
  for (const name of ['recorded', 'offline', 'shrunk', 'kept'])
    await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordEditsOnDisk({ 'recorded.md': `${LONG('recorded')}Edited on disk.\n` });
  const offlineText = `${LONG('offline')}Edited while the app was closed.\n`;
  await writeFile(join(folder, 'offline.md'), offlineText);
  await writeFile(join(folder, 'shrunk.md'), '# Short\n');
  const saved = await savedPages();
  const disk = await folderBytes();

  const reviewed = await review();
  const moved = await move();

  const waiting = [{ cause: 'file-changed', paths: ['recorded.md'] }];
  expect(reviewed.waiting).toEqual(waiting);
  expect(moved.waiting).toEqual(waiting);
  expect(saved['recorded.md']?.text).toBe(`${LONG('recorded')}${WRITTEN_IN_APP}`);
  const after = await savedPages();
  expect(after['recorded.md']).toEqual(saved['recorded.md']);
  expect(after['kept.md']).toEqual(saved['kept.md']);
  expect(after['offline.md']?.text).toBe(offlineText);
  expect(after['shrunk.md']?.text).toBe('# Short\n');
  expect(await folderBytes()).toEqual(disk);
  expect(seedsOf(moved)).toEqual([
    { relPath: 'kept.md', base: LONG('kept') },
    { relPath: 'offline.md', base: offlineText },
    { relPath: 'recorded.md', base: saved['recorded.md']?.text, hold: 'file-changed' },
    { relPath: 'shrunk.md', base: '# Short\n' },
  ]);
  const moves = Object.fromEntries(
    moved.seeds.map((seed) => [seed.relPath, replicaText(seed.replicaUpdate)]),
  );
  expect(moves['offline.md']).toBe(offlineText);
  expect(moves['recorded.md']).toBe(saved['recorded.md']?.text);
});

test('a page whose own file matches its text gets no hold beside an outside file whose name clashes with it, and the outside file is what waits, in the review as in the move, with nothing blocked', async () => {
  const dotless = '\u0131.md';
  for (const name of ['i', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await settleOnce();
  await writeFile(join(folder, dotless), '# Outside\n');
  const disk = await folderBytes();

  const reviewed = await review();
  const moved = await move();

  const waiting = [{ cause: 'refused-name', paths: [dotless] }];
  expect(reviewed.blockers).toEqual([]);
  expect(reviewed.waiting).toEqual(waiting);
  expect(moved.waiting).toEqual(waiting);
  expect(seedsOf(moved)).toEqual([
    { relPath: 'i.md', base: LONG('i') },
    { relPath: 'kept.md', base: LONG('kept') },
  ]);
  expect(await folderBytes()).toEqual(disk);
});

test.skipIf(CASE_INSENSITIVE_TMP)(
  'on a disk that keeps letter case, two attachments, or a page and an attachment, whose names differ only by letter case block the move, while a clashing file the move does not send waits instead',
  async () => {
    for (const name of ['note', 'Notes/a']) {
      await mkdir(join(folder, name, '..'), { recursive: true });
      await writeFile(join(folder, `${name}.md`), LONG(name));
    }
    await settleOnce();
    await writeFile(join(folder, 'Photo.png'), 'one');
    await writeFile(join(folder, 'photo.png'), 'two');
    await mkdir(join(folder, 'notes'));
    await writeFile(join(folder, 'notes', 'pic.png'), 'three');
    await writeFile(join(folder, 'NOTE.md'), '# Outside\n');

    const reviewed = await review();

    expect(reviewed.blockers).toEqual([
      { reason: 'name-collision', items: ['Notes', 'Photo.png', 'notes', 'photo.png'] },
    ]);
    expect(reviewed.waiting).toEqual([{ cause: 'refused-name', paths: ['NOTE.md'] }]);
  },
);

test('a move during a Git operation refuses before it takes anything in, and once the operation is finished it moves and holds exactly the pages that had holds', async () => {
  for (const name of ['recorded', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordEditsOnDisk({ 'recorded.md': `${LONG('recorded')}Edited on disk.\n` });
  await startGitOperation('MERGE_HEAD');
  const saved = await savedPages();
  const disk = await folderBytes();

  await expect(move()).rejects.toMatchObject({
    name: 'FolderSyncPausedError',
    message: expect.stringContaining('Moving this brain to the cloud'),
  });
  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);

  await rm(join(folder, '.git', 'MERGE_HEAD'));
  const moved = await move();

  expect(moved.waiting).toEqual([{ cause: 'file-changed', paths: ['recorded.md'] }]);
  expect(seedsOf(moved)).toEqual([
    { relPath: 'kept.md', base: LONG('kept') },
    { relPath: 'recorded.md', base: saved['recorded.md']?.text, hold: 'file-changed' },
  ]);
  expect(await savedPages()).toEqual(saved);
});

test.for(GIT_BUSY)(
  'a held page whose file is renamed on disk to a name past the page limit while Git is busy in the folder with $marker, still there after the short wait for a lock, sends nothing of the file, because the move refuses before it reads the folder',
  async ({ marker, refusal }) => {
    for (const name of ['notes', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
    await recordEditsOnDisk({ 'notes.md': `${LONG('notes')}Edited on disk.\n` });
    await startGitOperation(marker);
    await rename(join(folder, 'notes.md'), join(folder, 'plan.md'));
    await writeFile(join(folder, 'plan.md'), markdownOfBytes(PAST_THE_PAGE_LIMIT, 'Plan'));
    const saved = await savedPages();
    const disk = await folderBytes();

    const exported = exportLocalBrainForCloud({
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
      contentDir: folder,
      projectDir: folder,
      stateRoot,
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: false, settings: false },
    });

    await expect(
      exported.then((moved) => moved.attachments.map((attachment) => attachment.relPath)),
    ).rejects.toMatchObject({ name: refusal, message: expect.stringContaining(marker) });
    expect(await savedPages()).toEqual(saved);
    expect(await folderBytes()).toEqual(disk);
  },
);

test('a link or a folder put at a page path with no hold is listed in the review as the local brain refuses it, and the move takes the change in as the local brain always has, leaving the page out and listing the link it refuses', async () => {
  for (const name of ['linked', 'folder', 'kept'])
    await writeFile(join(folder, `${name}.md`), LONG(name));
  await settleOnce();
  await writeFile(join(base, 'outside.md'), LONG('outside'));
  await rm(join(folder, 'linked.md'));
  await symlink(join(base, 'outside.md'), join(folder, 'linked.md'));
  await rm(join(folder, 'folder.md'));
  await mkdir(join(folder, 'folder.md'));

  const reviewed = await review();
  const moved = await move();

  expect(reviewed.waiting).toEqual([
    { cause: 'not-a-file', paths: ['folder.md'] },
    { cause: 'symlink', paths: ['linked.md'] },
  ]);
  expect(moved.waiting).toEqual([{ cause: 'symlink', paths: ['linked.md'] }]);
  expect(seedsOf(moved)).toEqual([{ relPath: 'kept.md', base: LONG('kept') }]);
  expect(moved.manifest.counts).toMatchObject({ docs: 1 });
});

test('a link the local brain refuses, named like a page with no page behind it, is listed as a symbolic link and counted among the files that still need attention, with nothing seeded or held for it', async () => {
  for (const name of ['linked', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await settleOnce();
  await writeFile(join(base, 'outside.md'), LONG('outside'));
  await rm(join(folder, 'linked.md'));
  await symlink(join(base, 'outside.md'), join(folder, 'linked.md'));
  await settleOnce();
  expect(Object.keys(await savedPages())).toEqual(['kept.md']);
  const disk = await folderBytes();

  const moved = await move();

  expect(moved.waiting).toEqual([{ cause: 'symlink', paths: ['linked.md'] }]);
  expect(cloudConvertWaitingFileCount(moved.waiting)).toBe(1);
  expect(seedsOf(moved)).toEqual([{ relPath: 'kept.md', base: LONG('kept') }]);
  expect(moved.links).toEqual([]);
  expect(await folderBytes()).toEqual(disk);
});

test('a page a .gitignore rule leaves out of the move is listed with the ignored documents and not as waiting, in the review as in the move, though an edit on disk was recorded for it before the rule', async () => {
  for (const name of ['ignored', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordEditsOnDisk({ 'ignored.md': `${LONG('ignored.md')}Edited on disk.\n` });
  await writeFile(join(folder, '.gitignore'), 'ignored.md\n');

  const reviewed = await review();
  const moved = await move();

  expect(reviewed.staysLocal).toContainEqual(
    expect.objectContaining({ kind: 'ignored-document', count: 1 }),
  );
  expect(reviewed.waiting).toEqual([]);
  expect(moved.waiting).toEqual([]);
  expect(moved.seeds.map((seed) => seed.relPath)).toEqual(['.gitignore', 'kept.md']);
});

test('a settled brain reviews as nothing waiting while its folder is open, as the move finds it', async () => {
  for (const name of ['first', 'second']) await writeFile(join(folder, `${name}.md`), LONG(name));

  const reviewed = await reviewWhileOpen();
  const moved = await move();

  expect(reviewed.waiting).toEqual([]);
  expect(moved.waiting).toEqual([]);
});

test('each held page is seeded by what is at its path: a regular file carries the hold with the page text as base, an empty path carries one only for a file deleted on disk, and bytes that are not UTF-8 are seeded without one; held pages keep their text, history and files, and an empty path folder sync will simply write is not left on the list', async () => {
  const pages = ['kept', 'recorded', 'bytes', 'deleted', 'interrupted'];
  for (const name of pages) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordRows({ 'deleted.md': 'external-deletion', 'interrupted.md': 'unaccounted-file' });
  await recordEditsOnDisk({ 'recorded.md': `${LONG('recorded')}Edited on disk.\n` });
  await rm(join(folder, 'interrupted.md'));
  await rm(join(folder, 'deleted.md'));
  await writeFile(
    join(folder, 'bytes.md'),
    Buffer.concat([Buffer.from('# bytes\n\n'), Buffer.from([0xff, 0xfe, 0x0a])]),
  );
  const saved = await savedPages();
  const disk = await folderBytes();

  const moved = await move();

  expect(moved.waiting).toEqual([
    { cause: 'disk-change-not-applied', paths: ['deleted.md'] },
    { cause: 'file-changed', paths: ['recorded.md'] },
    { cause: 'not-utf8', paths: ['bytes.md'] },
  ]);
  expect(moved.stranded).toEqual([]);
  const page = (name: string) => saved[`${name}.md`]?.text;
  expect(seedsOf(moved)).toEqual([
    { relPath: 'bytes.md', base: page('bytes') },
    {
      relPath: 'deleted.md',
      base: page('deleted'),
      hold: 'disk-change-not-applied',
      deletedOnDisk: true,
    },
    { relPath: 'kept.md', base: page('kept') },
    { relPath: 'recorded.md', base: page('recorded'), hold: 'file-changed' },
  ]);
  expect(Object.keys(saved).sort()).toEqual(pages.map((name) => `${name}.md`).sort());
  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);
});

test('a page whose file was deleted on disk and that also has a stricter record moves with the deletion as its hold, and is listed under the deletion after the move, so the list names what folder sync holds', async () => {
  for (const name of ['deleted', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordRows({ 'deleted.md': 'external-deletion' });
  await recordRows({ 'deleted.md': 'unaccounted-file' });
  await rm(join(folder, 'deleted.md'));
  const saved = await savedPages();
  const disk = await folderBytes();

  const reviewed = await review();
  const moved = await move();

  expect(reviewed.waiting).toEqual([{ cause: 'write-interrupted', paths: ['deleted.md'] }]);
  expect(moved.waiting).toEqual([{ cause: 'disk-change-not-applied', paths: ['deleted.md'] }]);
  expect(seedsOf(moved)).toEqual([
    {
      relPath: 'deleted.md',
      base: saved['deleted.md']?.text,
      hold: 'disk-change-not-applied',
      deletedOnDisk: true,
    },
    { relPath: 'kept.md', base: LONG('kept') },
  ]);
  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);
});

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page file renamed in letter case only while the app was closed is listed in the review, and the move takes the rename, so the page moves under the file spelling with its text and history and nothing waits',
  async () => {
    for (const name of ['Spelled', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
    await settleOnce();
    await rename(join(folder, 'Spelled.md'), join(folder, 'spelled.md'));
    const saved = await savedPages();

    const reviewed = await review();
    const moved = await move();

    expect(reviewed.waiting).toEqual([{ cause: 'refused-name', paths: ['Spelled.md'] }]);
    expect(moved.waiting).toEqual([]);
    expect(seedsOf(moved)).toEqual([
      { relPath: 'kept.md', base: LONG('kept') },
      { relPath: 'spelled.md', base: LONG('Spelled') },
    ]);
    expect(await savedPages()).toEqual({
      'kept.md': saved['kept.md'],
      'spelled.md': saved['Spelled.md'],
    });
  },
);

test.runIf(MODE_BITS_BIND)(
  'a page file nobody may read stops neither the review nor the move: it is listed as a file that is unavailable, and the page moves as saved with a carried hold, its file left as it is',
  async () => {
    for (const name of ['locked', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
    await settleOnce();
    const saved = await savedPages();
    const disk = await folderBytes();
    await chmod(join(folder, 'locked.md'), 0o000);

    const reviewed = await review();
    const moved = await move();

    const waiting = [{ cause: 'file-unavailable', paths: ['locked.md'] }];
    expect(reviewed.waiting).toEqual(waiting);
    expect(moved.waiting).toEqual(waiting);
    expect(seedsOf(moved)).toEqual([
      { relPath: 'kept.md', base: LONG('kept') },
      { relPath: 'locked.md', base: LONG('locked'), hold: 'file-unavailable' },
    ]);
    expect(await savedPages()).toEqual(saved);
    expect((await lstat(join(folder, 'locked.md'))).mode & 0o777).toBe(0);
    await chmod(join(folder, 'locked.md'), 0o644);
    expect(await folderBytes()).toEqual(disk);
  },
);

test.runIf(MODE_BITS_BIND)(
  'a page file nobody may read, whose saved page is past the page limit, stops neither the review nor the move: it is listed as a file that is unavailable, nothing of it is uploaded or counted as moving, and its file is left as it is',
  async () => {
    await writeFile(join(folder, 'huge.md'), markdownOfBytes(PAST_THE_PAGE_LIMIT, 'Huge'));
    await writeFile(join(folder, 'kept.md'), LONG('kept'));
    await settleOnce();
    const saved = await savedPages();
    const disk = await folderBytes();
    await chmod(join(folder, 'huge.md'), 0o000);

    const reviewed = await review();
    const moved = await move();

    const waiting = [{ cause: 'file-unavailable', paths: ['huge.md'] }];
    expect(reviewed.waiting).toEqual(waiting);
    expect(reviewed.readOnlyPages).toEqual({ count: 0, examples: [] });
    expect(moved.waiting).toEqual(waiting);
    expect(moved.attachments).toEqual([]);
    expect(moved.stranded).toEqual([]);
    expect(seedsOf(moved)).toEqual([{ relPath: 'kept.md', base: LONG('kept') }]);
    expect(await savedPages()).toEqual(saved);
    expect((await lstat(join(folder, 'huge.md'))).mode & 0o777).toBe(0);
    await chmod(join(folder, 'huge.md'), 0o644);
    expect(await folderBytes()).toEqual(disk);
  },
);

test.for([
  { variant: 'file', page: 'held.md', renamed: 'moved.md', move: ['held.md', 'moved.md'] },
  {
    variant: 'folder',
    page: 'drafts/held.md',
    renamed: 'final/held.md',
    move: ['drafts', 'final'],
  },
] as const)(
  'a held page whose $variant was renamed on disk while the app was closed keeps its hold through the move: the page takes the new name with its saved text and history, nothing of its file is taken in, and the hold is carried at the new path',
  async ({ page, renamed, move: [from, to] }) => {
    await mkdir(join(folder, page, '..'), { recursive: true });
    for (const path of [page, 'kept.md']) await writeFile(join(folder, path), LONG(path));
    await recordEditsOnDisk({ [page]: `${LONG(page)}Edited on disk.\n` });
    await rename(join(folder, from), join(folder, to));
    const saved = await savedPages();
    const disk = await folderBytes();

    const moved = await move();

    expect(moved.waiting).toEqual([{ cause: 'file-changed', paths: [renamed] }]);
    expect(seedsOf(moved)).toEqual(
      [
        { relPath: renamed, base: saved[page]?.text, hold: 'file-changed' },
        { relPath: 'kept.md', base: LONG('kept.md') },
      ].sort((a, b) => (a.relPath < b.relPath ? -1 : 1)),
    );
    expect(await savedPages()).toEqual({ 'kept.md': saved['kept.md'], [renamed]: saved[page] });
    expect(await folderBytes()).toEqual(disk);
  },
);

test.for([
  {
    producer: 'an outside file at the new name',
    onDisk: { path: 'new.md', text: '# Written outside OpenKnowledge\n' },
    reason: 'external-edit',
    waiting: [{ cause: 'outside-file', paths: ['new.md'] }],
    seeds: (saved: string | undefined) => [
      { relPath: 'kept.md', base: LONG('kept') },
      { relPath: 'new.md', base: saved, hold: 'outside-file' },
    ],
  },
  {
    producer: 'an outside edit at the old name',
    onDisk: { path: 'old.md', text: `${LONG('old')}Edited outside OpenKnowledge.\n` },
    reason: 'rename-versus-external-edit',
    waiting: [],
    seeds: () => [{ relPath: 'kept.md', base: LONG('kept') }],
  },
] as const)(
  'a page renamed in the app whose rename is held by $producer moves under its new name with its saved text, carries a hold where a file is at the new name, and hands the file left at the old name to folder sync as stranded',
  async ({ onDisk, reason, waiting, seeds }) => {
    for (const name of ['old', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
    await settleOnce();
    expect(
      await recordHeldRename(storedDocumentPath('old.md'), storedDocumentPath('new.md'), onDisk),
    ).toContain(reason);
    const saved = await savedPages();
    expect(Object.keys(saved).sort()).toEqual(['kept.md', 'new.md']);
    const disk = await folderBytes();

    const moved = await move();

    expect(moved.waiting).toEqual(waiting);
    expect(seedsOf(moved)).toEqual(seeds(saved['new.md']?.text));
    expect(moved.stranded).toEqual([{ relPath: 'old.md', hold: 'left-at-old-name' }]);
    expect(await savedPages()).toEqual(saved);
    expect(await folderBytes()).toEqual(disk);
  },
);

async function recordHeldLetterCaseRename(): Promise<void> {
  for (const name of ['old', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await settleOnce();
  expect(
    await recordHeldRename(storedDocumentPath('old.md'), storedDocumentPath('OLD.md'), {
      path: 'old.md',
      text: `${LONG('old')}Edited outside OpenKnowledge.\n`,
    }),
  ).toContain('rename-versus-external-edit');
}

test.runIf(CASE_INSENSITIVE_TMP)(
  'a page renamed in the app in letter case only, whose rename is held by an outside edit at its file, is reviewed and moves under its new name with its saved text, and carries a hold on that file, which this disk spells the old way',
  async () => {
    await recordHeldLetterCaseRename();
    const saved = await savedPages();
    expect(Object.keys(saved).sort()).toEqual(['OLD.md', 'kept.md']);
    const disk = await folderBytes();

    const reviewed = await review();
    const moved = await move();

    const waiting = [{ cause: 'refused-name', paths: ['OLD.md'] }];
    expect(reviewed.waiting).toEqual(waiting);
    expect(moved.waiting).toEqual(waiting);
    expect(seedsOf(moved)).toEqual([
      { relPath: 'OLD.md', base: saved['OLD.md']?.text, hold: 'refused-name' },
      { relPath: 'kept.md', base: LONG('kept') },
    ]);
    expect(moved.stranded).toEqual([]);
    expect(await savedPages()).toEqual(saved);
    expect(await folderBytes()).toEqual(disk);
  },
);

test.skipIf(CASE_INSENSITIVE_TMP)(
  'on a disk that keeps letter case, a page renamed in the app in letter case only, whose rename is held by an outside edit at its old file, moves under its new name with its saved text and hands the file at the old name to folder sync as stranded',
  async () => {
    await recordHeldLetterCaseRename();
    const saved = await savedPages();
    expect(Object.keys(saved).sort()).toEqual(['OLD.md', 'kept.md']);
    const disk = await folderBytes();

    const moved = await move();

    expect(moved.waiting).toEqual([]);
    expect(seedsOf(moved)).toEqual([{ relPath: 'kept.md', base: LONG('kept') }]);
    expect(moved.stranded).toEqual([{ relPath: 'old.md', hold: 'left-at-old-name' }]);
    expect(await savedPages()).toEqual(saved);
    expect(await folderBytes()).toEqual(disk);
  },
);

test('a held page whose file grew past the page limit is reviewed and moves as its saved page with its history, carries its hold, and nothing of its file is uploaded', async () => {
  for (const name of ['grown', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordEditsOnDisk({ 'grown.md': markdownOfBytes(PAST_THE_PAGE_LIMIT, 'Grown') });
  const saved = await savedPages();
  const disk = await folderBytes();

  const reviewed = await review();
  const moved = await move();

  expect(reviewed.readOnlyPages).toEqual({ count: 0, examples: [] });
  expect(reviewed.counts).toMatchObject({ documents: 2, attachments: 0 });
  expect(reviewed.waiting).toEqual([{ cause: 'file-changed', paths: ['grown.md'] }]);
  expect(moved.attachments).toEqual([]);
  expect(moved.stranded).toEqual([]);
  expect(moved.waiting).toEqual([{ cause: 'file-changed', paths: ['grown.md'] }]);
  expect(seedsOf(moved)).toEqual([
    { relPath: 'grown.md', base: saved['grown.md']?.text, hold: 'file-changed' },
    { relPath: 'kept.md', base: LONG('kept') },
  ]);
  expect(moved.manifest.counts).toMatchObject({ docs: 2 });
  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);
});

test('a held page whose saved text is itself past the page limit uploads nothing of its file and hands the file to folder sync as stranded', async () => {
  await writeFile(join(folder, 'huge.md'), markdownOfBytes(PAST_THE_PAGE_LIMIT, 'Huge'));
  await writeFile(join(folder, 'kept.md'), LONG('kept'));
  await recordEditsOnDisk({
    'huge.md': `${markdownOfBytes(PAST_THE_PAGE_LIMIT, 'Huge')}Edited on disk.\n`,
  });
  const saved = await savedPages();
  const disk = await folderBytes();

  const moved = await move();

  expect(moved.attachments).toEqual([]);
  expect(moved.waiting).toEqual([]);
  expect(moved.stranded).toEqual([{ relPath: 'huge.md', hold: 'file-changed' }]);
  expect(seedsOf(moved)).toEqual([{ relPath: 'kept.md', base: LONG('kept') }]);
  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);
});

test('a held text page keeps its hold, saved text and history through the move when a page for its name is written beside it after the hold', async () => {
  await writeFile(join(folder, 'tool.py'), 'print("first")\n');
  await writeFile(join(folder, 'kept.md'), LONG('kept'));
  await recordEditsOnDisk({ 'tool.py': 'print("edited on disk")\n' });
  await writeFile(
    join(folder, 'tool.py.md'),
    '# Tool\n\nA page written beside the held text file.\n',
  );
  const saved = await savedPages();
  const disk = await folderBytes();

  const moved = await move();

  expect(moved.attachments.map((attachment) => attachment.relPath)).toEqual([]);
  expect(seedsOf(moved)).toEqual([
    { relPath: 'kept.md', base: LONG('kept') },
    { relPath: 'tool.py', base: saved['tool.py']?.text, hold: 'file-changed' },
    { relPath: 'tool.py.md', base: '# Tool\n\nA page written beside the held text file.\n' },
  ]);
  expect(moved.waiting).toEqual([{ cause: 'file-changed', paths: ['tool.py'] }]);
  expect(await savedPages()).toEqual({
    ...saved,
    'tool.py.md': {
      text: '# Tool\n\nA page written beside the held text file.\n',
      updates: expect.any(Number),
    },
  });
  expect(await folderBytes()).toEqual(disk);
});

test('a held page never written to disk keeps its hold through the move instead of taking in the file found at its path', async () => {
  await writeFile(join(folder, 'kept.md'), LONG('kept'));
  const held: Holds = { publication: new Set(['new.md']), intake: new Set() };
  const runtime = await openRuntime(held);
  await runtime.files.reconcile();
  expect(
    await runtime.storage.docRegistry.create(storedDocumentPath('new.md'), {
      actor: 'user',
      session: 'editor',
      summary: undefined,
    }),
  ).toMatchObject({ ok: true });
  const outside = 'On disk before the page was first written.\n';
  const { rows } = await runtime.project.db.query<{ workspace_id: string }>(
    'SELECT workspace_id FROM doc_mapping WHERE rel_path = ?',
    ['kept.md'],
  );
  await runtime.project.db.query(
    'INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text) VALUES (?, ?, ?, ?, ?, ?)',
    [
      rows[0]?.workspace_id,
      runtime.storage.docRegistry.idForPath(storedDocumentPath('new.md')),
      'external-edit',
      '',
      outside,
      '',
    ],
  );
  await runtime.close();
  await writeFile(join(folder, 'new.md'), outside);
  const saved = await savedPages();
  const disk = await folderBytes();

  const moved = await move();

  expect(saved['new.md']).toEqual({ text: '', updates: expect.any(Number) });
  expect(await savedPages()).toEqual(saved);
  expect(seedsOf(moved).find((seed) => seed.relPath === 'new.md')).not.toMatchObject({
    base: outside,
  });
  expect(await folderBytes()).toEqual(disk);
});

test('a review or move whose read of the recorded holds fails stops before it takes anything in, instead of reading the failure as no holds', async () => {
  for (const name of ['recorded', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  await recordEditsOnDisk({ 'recorded.md': `${LONG('recorded')}Edited on disk.\n` });
  const saved = await savedPages();
  const disk = await folderBytes();
  const db = openNodeSqliteDb(brainDatabasePath(stateRoot, brainId), { fileMustExist: true });
  try {
    await db.query('ALTER TABLE quarantine RENAME TO quarantine_unreadable');
  } finally {
    db.close();
  }

  await expect(review()).rejects.toThrow(/quarantine/);
  await expect(move()).rejects.toThrow(/quarantine/);

  expect(await savedPages()).toEqual(saved);
  expect(await folderBytes()).toEqual(disk);
});

test('a held page linking to a page renamed on disk keeps its saved text and history through the move, while a page with no hold has its link rewritten', async () => {
  const linking = (title: string) => `# ${title}\n\nSee [the target](target.md).\n`;
  await writeFile(join(folder, 'target.md'), LONG('target'));
  await writeFile(join(folder, 'held.md'), linking('Held'));
  await writeFile(join(folder, 'plain.md'), linking('Plain'));
  await recordEditsOnDisk({ 'held.md': `${linking('Held')}\nEdited on disk.\n` });
  await rename(join(folder, 'target.md'), join(folder, 'renamed.md'));
  const saved = await savedPages();
  expect(saved['held.md']?.text).toContain('(target.md)');

  const moved = await move();

  expect(moved.waiting).toEqual([{ cause: 'file-changed', paths: ['held.md'] }]);
  const after = await savedPages();
  expect(after['held.md']).toEqual(saved['held.md']);
  expect(after['plain.md']?.text).toBe('# Plain\n\nSee [the target](renamed.md).\n');
  expect(after['renamed.md']?.text).toBe(LONG('target'));
  expect(seedsOf(moved).find((seed) => seed.relPath === 'held.md')).toEqual({
    relPath: 'held.md',
    base: saved['held.md']?.text,
    hold: 'file-changed',
  });
});

test('a held page whose own file is renamed on disk into another folder keeps its saved text, with its relative links as they were, and its history through the move', async () => {
  await writeFile(join(folder, 'target.md'), LONG('target'));
  await mkdir(join(folder, 'docs'));
  await writeFile(join(folder, 'docs', 'held.md'), '# Held\n\nSee [the target](../target.md).\n');
  await recordRows({ 'docs/held.md': 'external-edit' });
  await rename(join(folder, 'docs', 'held.md'), join(folder, 'held.md'));
  const saved = await savedPages();

  await move();

  const after = await savedPages();
  expect(after['docs/held.md']).toBeUndefined();
  expect(after['held.md']).toEqual(saved['docs/held.md']);
});

test('a held page linking into a folder renamed on disk, or embedding an attachment renamed on disk, keeps its saved text and history through the move, while a page with no hold is rewritten', async () => {
  const linking = (title: string) =>
    `# ${title}\n\nSee [the target](plans/target.md).\n\n![A picture](picture.png)\n`;
  await mkdir(join(folder, 'plans'));
  await writeFile(join(folder, 'plans', 'target.md'), LONG('target'));
  await writeFile(join(folder, 'picture.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  await writeFile(join(folder, 'held.md'), linking('Held'));
  await writeFile(join(folder, 'plain.md'), linking('Plain'));
  await recordEditsOnDisk({ 'held.md': `${linking('Held')}\nEdited on disk.\n` });
  await rename(join(folder, 'plans'), join(folder, 'drafts'));
  await rename(join(folder, 'picture.png'), join(folder, 'photo.png'));
  const saved = await savedPages();

  await move();

  const after = await savedPages();
  expect(after['held.md']).toEqual(saved['held.md']);
  expect(after['plain.md']?.text).toBe(
    '# Plain\n\nSee [the target](drafts/target.md).\n\n![A picture](photo.png)\n',
  );
});

async function openOnCommittedBranch(
  onFileSyncPass?: (pass: LocalFileSyncPass) => Promise<void>,
): Promise<LocalBrainRuntime> {
  for (const name of ['notes', 'kept']) await writeFile(join(folder, `${name}.md`), LONG(name));
  git('init', '--quiet', '--initial-branch=main');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'first');
  git('switch', '--quiet', '-c', 'feature');
  git('mv', 'notes.md', 'plan.md');
  git('commit', '--quiet', '-m', 'rename');
  git('switch', '--quiet', 'main');
  await writeFile(join(folder, 'kept.md'), `${LONG('kept')}Committed on main.\n`);
  git('commit', '--quiet', '-am', 'second');
  const runtime = await openRuntime(undefined, onFileSyncPass);
  expect((await runtime.files.reconcile()).fenced).toBeUndefined();
  return runtime;
}

test('the move waits out a Git lock file that is gone within the short wait, and reads the folder once it is', async () => {
  const lock = join(folder, '.git', 'index.lock');
  let removeOnSight = false;
  let sawLock = false;
  const runtime = await openOnCommittedBranch(async (pass) => {
    if (!removeOnSight || pass.fenced === undefined) return;
    sawLock = true;
    await rm(lock, { force: true });
  });
  await writeFile(lock, '');
  expect((await runtime.files.reconcile()).fenced?.reasons).toEqual(['index.lock']);
  removeOnSight = true;

  const read = await runtime.files.withSettlePass(async (pass) => pass.fenced, {
    action: 'Moving this brain to the cloud',
  });

  expect(sawLock).toBe(true);
  expect(read).toBeUndefined();
});

test('the move refuses, handing back nothing to upload, when a Git operation starts while it reads the folder and is still in progress when it ends', async () => {
  const runtime = await openOnCommittedBranch();

  const exported = runtime.files.withSettlePass(
    async (pass) => {
      expect(pass.fenced).toBeUndefined();
      await writeFile(join(folder, '.git', 'MERGE_HEAD'), `${'0'.repeat(40)}\n`);
      return 'read while Git started a merge';
    },
    { action: 'Moving this brain to the cloud' },
  );

  await expect(exported).rejects.toMatchObject({
    name: 'FolderSyncPausedError',
    message: expect.stringContaining('Moving this brain to the cloud'),
  });
});

test('the move refuses, handing back nothing to upload, when a Git command takes the index lock while it reads the folder and still holds it past the short wait when the read ends', async () => {
  const runtime = await openOnCommittedBranch();

  const exported = runtime.files.withSettlePass(
    async (pass) => {
      expect(pass.fenced).toBeUndefined();
      await writeFile(join(folder, '.git', 'index.lock'), '');
      return 'read while a Git command took the index lock';
    },
    { action: 'Moving this brain to the cloud' },
  );

  await expect(exported).rejects.toMatchObject({
    name: 'LocalFilesUnsettledError',
    reason: 'git-operation',
    message: expect.stringContaining('index.lock'),
  });
});

test('the move refuses, handing back nothing to upload, when a rebase starts and finishes while it reads the folder', async () => {
  const runtime = await openOnCommittedBranch();

  const exported = runtime.files.withSettlePass(
    async (pass) => {
      expect(pass.fenced).toBeUndefined();
      git('rebase', '--quiet', 'feature');
      return 'read while Git renamed a file';
    },
    { action: 'Moving this brain to the cloud' },
  );

  await expect(exported).rejects.toMatchObject({ name: 'GitTransitionDuringPass' });
});

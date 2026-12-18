import { randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@inkeep/openknowledge-server';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect, onTestFinished, test, vi } from 'vitest';
import { isPublicationArtifactOf } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  deletePage,
  type FolderHostSandbox,
  livePageNames,
  makeFolderHostSandbox,
  movePage,
  onDisk,
  openState,
  renamePage,
  settledOrRefusal,
  unsettledObligations,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { BRAIN_DATABASE_FILE } from './named-brain-metadata.ts';

const refusedRename = vi.hoisted(() => ({ from: undefined as string | undefined }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      if (refusedRename.from !== undefined && from === refusedRename.from)
        throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), {
          code: 'EPERM',
        });
      return server.tracedRename(from, to, publish);
    },
  };
});

const PLAIN_STEM = 'n'.repeat(252);
const PORTABLE_MULTIBYTE_STEM = '漢'.repeat(84);

function longestMultiByteStem(): string {
  const probe = mkdtempSync(join(tmpdir(), 'ok-long-name-probe-'));
  try {
    writeFileSync(join(probe, `${'漢'.repeat(252)}.md`), '');
    return '漢'.repeat(252);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw error;
    return PORTABLE_MULTIBYTE_STEM;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const LONGEST_PORTABLE_NAMES = [
  { letters: 'plain letters', stem: PLAIN_STEM },
  { letters: 'multi-byte letters', stem: PORTABLE_MULTIBYTE_STEM },
];

const LONGEST_DISK_NAMES = [
  { letters: 'plain letters', stem: PLAIN_STEM },
  { letters: 'multi-byte letters', stem: longestMultiByteStem() },
];

const BASE = '# Long\n\nBase.\n';
const CREATED = '# Long\n\nCreated by an agent.\n';
const EDITED = '# Long\n\nEdited by an agent.\n';
const EDITED_OUTSIDE = '# Long\n\nEdited by another program.\n';

async function openSandbox(
  files: Readonly<Record<string, string>>,
): Promise<{ readonly sandbox: FolderHostSandbox; readonly host: LocalFolderHost }> {
  const sandbox = await makeFolderHostSandbox(files, 'ok-long-names-');
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  return { sandbox, host };
}

const STATE_FOLDERS = new Set(['.openknowledge']);

function entriesIn(folder: string): string[] {
  return readdirSync(folder)
    .filter((name) => !STATE_FOLDERS.has(name))
    .sort();
}

async function expectNothingHeld(host: LocalFolderHost): Promise<void> {
  expect(await settledOrRefusal(host)).toBe('ran');
  expect(await unsettledObligations(host)).toEqual([]);
  expect(await openState(host)).toEqual({ conflicts: [], publicationsInFlight: 0 });
}

test.each(LONGEST_PORTABLE_NAMES)(
  'a page at the longest file name this disk holds within 255 UTF-8 bytes, in $letters, is created and edited by an agent, and its file holds each latest text with nothing held',
  async ({ stem }) => {
    const { sandbox, host } = await openSandbox({ 'a.md': '# A\n' });
    const file = `${stem}.md`;

    expect(await writeAsAgent(host, stem, CREATED)).toEqual({ outcome: 'applied', saved: true });
    expect(await onDisk(join(sandbox.folder, file))).toBe(CREATED);
    await expectNothingHeld(host);

    expect(await writeAsAgent(host, stem, EDITED)).toEqual({ outcome: 'applied', saved: true });
    expect(await onDisk(join(sandbox.folder, file))).toBe(EDITED);
    await expectNothingHeld(host);
    expect(entriesIn(sandbox.folder)).toEqual(['a.md', file].sort());
  },
);

test.each(LONGEST_PORTABLE_NAMES)(
  'a page renamed in the app into the longest file name this disk holds within 255 UTF-8 bytes, in $letters, lands there with its text, and a save after the rename lands too',
  async ({ stem }) => {
    const { sandbox, host } = await openSandbox({ 'short.md': BASE });
    const file = `${stem}.md`;

    await renamePage(host, 'short.md', file);
    await host.localBrain.files.reconcile();
    expect(await onDisk(join(sandbox.folder, file))).toBe(BASE);
    expect(await onDisk(join(sandbox.folder, 'short.md'))).toBeNull();
    await expectNothingHeld(host);

    expect(await writeAsAgent(host, stem, EDITED)).toEqual({ outcome: 'applied', saved: true });
    expect(await onDisk(join(sandbox.folder, file))).toBe(EDITED);
    await expectNothingHeld(host);
    expect(entriesIn(sandbox.folder)).toEqual([file]);
  },
);

test.each(LONGEST_DISK_NAMES)(
  'a page at the longest file name this disk holds, in $letters, is deleted in the app with its file after an agent saved to it',
  async ({ stem }) => {
    const file = `${stem}.md`;
    const { sandbox, host } = await openSandbox({ [file]: BASE, 'b.md': '# B\n' });

    expect(await writeAsAgent(host, stem, EDITED)).toEqual({ outcome: 'applied', saved: true });
    expect(await deletePage(host, file)).toBe(200);
    await host.localBrain.files.reconcile();

    expect(await onDisk(join(sandbox.folder, file))).toBeNull();
    expect(await livePageNames(host)).toEqual(['b.md']);
    await expectNothingHeld(host);
    expect(entriesIn(sandbox.folder)).toEqual(['b.md']);
  },
);

const DEEP_FOLDERS = Array.from({ length: 5 }, (_, depth) => `${depth}${'f'.repeat(59)}`).join('/');

test("a page with a short name in folders that take its path past Windows' 260-character limit is created, edited, renamed and deleted in the app, and its file follows each step with nothing held", async () => {
  const { sandbox, host } = await openSandbox({ 'a.md': '# A\n' });
  const page = `${DEEP_FOLDERS}/note`;
  const file = `${page}.md`;
  const renamed = `${DEEP_FOLDERS}/renamed.md`;
  expect(join(sandbox.folder, file).length).toBeGreaterThan(260);

  expect(await writeAsAgent(host, page, CREATED)).toEqual({ outcome: 'applied', saved: true });
  expect(await onDisk(join(sandbox.folder, file))).toBe(CREATED);
  await expectNothingHeld(host);

  expect(await writeAsAgent(host, page, EDITED)).toEqual({ outcome: 'applied', saved: true });
  expect(await onDisk(join(sandbox.folder, file))).toBe(EDITED);
  await expectNothingHeld(host);

  await renamePage(host, file, renamed);
  await host.localBrain.files.reconcile();
  expect(await onDisk(join(sandbox.folder, renamed))).toBe(EDITED);
  expect(await onDisk(join(sandbox.folder, file))).toBeNull();
  await expectNothingHeld(host);

  expect(await deletePage(host, renamed)).toBe(200);
  await host.localBrain.files.reconcile();
  expect(await onDisk(join(sandbox.folder, renamed))).toBeNull();
  expect(await livePageNames(host)).toEqual(['a.md']);
  await expectNothingHeld(host);
  expect(entriesIn(join(sandbox.folder, DEEP_FOLDERS))).toEqual([]);
});

function brainDatabase(sandbox: FolderHostSandbox, host: LocalFolderHost): string {
  return join(
    sandbox.root,
    'state',
    'brains',
    host.localBrain.project.projectId,
    BRAIN_DATABASE_FILE,
  );
}

interface OlderPublication {
  readonly id: string;
  readonly phase: 'prepared' | 'captured' | 'held';
  readonly displacedIdentity: string | null;
}

function base64(text: string): string {
  return Buffer.from(text).toString('base64');
}

async function recordAsAnOlderVersion(
  database: string,
  file: string,
  publication: OlderPublication,
): Promise<void> {
  const db = openNodeSqliteDb(database, { fileMustExist: true });
  try {
    const mapping = (
      await db.query<{ workspace_id: string; doc_id: string }>(
        'SELECT workspace_id, doc_id FROM doc_mapping WHERE rel_path = ?',
        [file],
      )
    ).rows[0];
    const obligation = (
      await db.query<{ operation_id: number }>(
        `SELECT operation_id FROM local_projection_obligations
        WHERE rel_path = ? AND deleted = 0 AND settled_at IS NULL AND superseded_by IS NULL
        ORDER BY operation_id`,
        [file],
      )
    ).rows[0];
    if (mapping === undefined || obligation === undefined)
      throw new Error(`No mapped page with a waiting save at ${file}`);
    const payload = Buffer.from(
      JSON.stringify({
        version: 2,
        id: publication.id,
        seq: obligation.operation_id,
        relPath: file,
        accountedBytes: base64(BASE),
        incomingBytes: base64(EDITED),
        displacedBytes: publication.phase === 'captured' ? base64(BASE) : null,
        localBytes: publication.phase === 'held' ? base64(EDITED_OUTSIDE) : null,
        stagedIdentity: null,
        publicationSucceeded: false,
        acknowledgedDestination: null,
        displacedIdentity: publication.displacedIdentity,
        sourceRemoval: null,
        phase: publication.phase,
        holdReason: publication.phase === 'held' ? 'unaccounted-file' : null,
      }),
    );
    await db.query(
      `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload)
      VALUES (?, ?, 'ok:publication:v1', ?, ?)`,
      [mapping.workspace_id, mapping.doc_id, obligation.operation_id, payload],
    );
  } finally {
    db.close();
  }
}

test.each(LONGEST_DISK_NAMES)(
  'a page at the longest file name this disk holds, in $letters, whose save an older version held and whose deletion it could not finish is deleted with its file once this version opens the folder',
  async ({ stem }) => {
    const file = `${stem}.md`;
    const held = new Set([file]);
    const sandbox = await makeFolderHostSandbox(
      { [file]: BASE, 'b.md': '# B\n' },
      'ok-long-names-',
    );
    onTestFinished(() => sandbox.close());
    const older = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
    await older.opening;
    await older.localBrain.files.reconcile();
    expect(await writeAsAgent(older, stem, EDITED)).toMatchObject({ saved: false });
    const database = brainDatabase(sandbox, older);
    await older.close();
    await recordAsAnOlderVersion(database, file, {
      id: randomUUID(),
      phase: 'prepared',
      displacedIdentity: null,
    });

    const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
    await host.opening;
    expect(await deletePage(host, file)).toBe(200);
    held.clear();
    const pass = await host.localBrain.files.reconcile();

    expect(pass.projection.failedPublications).toBeUndefined();
    expect(await onDisk(join(sandbox.folder, file))).toBeNull();
    expect(await livePageNames(host)).toEqual(['b.md']);
    await expectNothingHeld(host);
    expect(entriesIn(sandbox.folder)).toEqual(['b.md']);
  },
);

test("an older version's save interrupted after it moved the page's file aside under today's temporary name is recovered once this version opens the folder: the file comes back and the waiting edit lands", async () => {
  const file = 'note.md';
  const held = new Set([file]);
  const sandbox = await makeFolderHostSandbox({ [file]: BASE, 'b.md': '# B\n' }, 'ok-long-names-');
  onTestFinished(() => sandbox.close());
  const older = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await older.opening;
  await older.localBrain.files.reconcile();
  expect(await writeAsAgent(older, 'note', EDITED)).toMatchObject({ saved: false });
  const database = brainDatabase(sandbox, older);
  await older.close();
  const id = randomUUID();
  const capture = join(sandbox.folder, `${file}.publication-capture.tmp.${id}`);
  await rename(join(sandbox.folder, file), capture);
  const moved = lstatSync(capture, { bigint: true });
  await recordAsAnOlderVersion(database, file, {
    id,
    phase: 'captured',
    displacedIdentity: `${moved.dev}:${moved.ino}`,
  });

  held.clear();
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();

  expect(await onDisk(join(sandbox.folder, file))).toBe(EDITED);
  await expectNothingHeld(host);
  expect(entriesIn(sandbox.folder)).toEqual(['b.md', file]);
});

const OLDER_ASIDE_STEM = '\u9801'.repeat(70);

function diskRefusesANameUnder255UnitsPast255Bytes(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ok-long-name-probe-'));
  try {
    writeFileSync(join(probe, '\u9801'.repeat(86)), '');
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENAMETOOLONG') throw error;
    return true;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

async function forgetShortArtifactNames(database: string): Promise<void> {
  const db = openNodeSqliteDb(database, { fileMustExist: true });
  try {
    const rows = (
      await db.query<{ workspace_id: string; doc_id: string; seq: number; payload: Uint8Array }>(
        "SELECT workspace_id, doc_id, seq, payload FROM pending_op WHERE op_id = 'ok:publication:v1'",
        [],
      )
    ).rows;
    if (rows.length !== 1)
      throw new Error(`Expected one stopped publication, found ${rows.length}`);
    for (const row of rows) {
      const { shortArtifactNames, ...recordedByAnOlderVersion } = JSON.parse(
        Buffer.from(row.payload).toString('utf8'),
      );
      expect(shortArtifactNames).toBe(true);
      await db.query(
        `UPDATE pending_op SET payload = ?
        WHERE workspace_id = ? AND doc_id = ? AND op_id = 'ok:publication:v1' AND seq = ?`,
        [
          Buffer.from(JSON.stringify(recordedByAnOlderVersion)),
          row.workspace_id,
          row.doc_id,
          row.seq,
        ],
      );
    }
  } finally {
    db.close();
  }
}

test("a long-named page whose rename an older version published but could not finish, since another program held its old file, has that old file removed without being moved aside once this version opens the folder, on a disk that refuses that version's moved-aside name", async (ctx) => {
  ctx.skip(
    !diskRefusesANameUnder255UnitsPast255Bytes(),
    "this disk holds a name of up to 255 UTF-16 units past 255 bytes, as APFS and NTFS do, so an older version's moved-aside name fits it and the rename moves the old file aside",
  );
  const oldFile = `${OLDER_ASIDE_STEM}.md`;
  const sandbox = await makeFolderHostSandbox(
    { [oldFile]: BASE, 'b.md': '# B\n' },
    'ok-long-names-',
  );
  onTestFinished(() => sandbox.close());
  onTestFinished(() => {
    refusedRename.from = undefined;
  });
  let intakeHeld = true;
  const holdIntake = (relPath: string) => intakeHeld && relPath === oldFile;
  const older = await sandbox.start({ holdIntake });
  await older.opening;
  await older.localBrain.files.reconcile();
  refusedRename.from = join(sandbox.folder, oldFile);
  expect(await movePage(older, oldFile, 'renamed.md')).toBe(200);
  await older.localBrain.files.reconcile();
  const database = brainDatabase(sandbox, older);
  await older.close();
  refusedRename.from = undefined;
  expect(await onDisk(join(sandbox.folder, oldFile))).toBe(BASE);
  expect(await onDisk(join(sandbox.folder, 'renamed.md'))).toBe(BASE);
  await forgetShortArtifactNames(database);

  const warn = vi.spyOn(getLogger('local-projector'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const host = await sandbox.start({ holdIntake });
  await host.opening;
  const recovered = await host.localBrain.files.reconcile();
  intakeHeld = false;
  await host.localBrain.files.reconcile();

  expect(recovered.projection.failedPublications).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(
    { docId: expect.any(String), relPath: oldFile },
    expect.stringContaining('no room for the moved-aside name'),
  );
  expect(await onDisk(join(sandbox.folder, oldFile))).toBeNull();
  expect(await onDisk(join(sandbox.folder, 'renamed.md'))).toBe(BASE);
  expect(await livePageNames(host)).toEqual(['b.md', 'renamed.md']);
  await expectNothingHeld(host);
  expect(
    readdirSync(sandbox.folder).filter(
      (name) =>
        isPublicationArtifactOf(name, oldFile) || isPublicationArtifactOf(name, 'renamed.md'),
    ),
  ).toEqual([]);
  expect(entriesIn(sandbox.folder)).toEqual(['b.md', 'renamed.md']);
});

async function recoveryVersions(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ bytes: Uint8Array }>(
    'SELECT bytes FROM recovery_version',
    [],
  );
  return rows.map(({ bytes }) => Buffer.from(bytes).toString('utf8'));
}

test("a long-named page whose save an older version held over another program's edit, and whose file that program then set to the save's text, is deleted with its file once this version opens the folder, on a disk that refuses that version's moved-aside name, keeping the text in recovery history", async (ctx) => {
  ctx.skip(
    !diskRefusesANameUnder255UnitsPast255Bytes(),
    "this disk holds a name of up to 255 UTF-16 units past 255 bytes, as APFS and NTFS do, so an older version's moved-aside name fits it and the file is moved aside before it is removed",
  );
  const file = `${OLDER_ASIDE_STEM}.md`;
  const held = new Set([file]);
  const sandbox = await makeFolderHostSandbox({ [file]: BASE, 'b.md': '# B\n' }, 'ok-long-names-');
  onTestFinished(() => sandbox.close());
  const older = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await older.opening;
  await older.localBrain.files.reconcile();
  expect(await writeAsAgent(older, OLDER_ASIDE_STEM, EDITED)).toMatchObject({ saved: false });
  const database = brainDatabase(sandbox, older);
  await older.close();
  await recordAsAnOlderVersion(database, file, {
    id: randomUUID(),
    phase: 'held',
    displacedIdentity: null,
  });
  writeFileSync(join(sandbox.folder, file), EDITED);

  const warn = vi.spyOn(getLogger('local-projector'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  expect(await deletePage(host, file)).toBe(200);
  held.clear();
  const pass = await host.localBrain.files.reconcile();

  expect(pass.projection.failedPublications).toBeUndefined();
  expect(warn).toHaveBeenCalledWith(
    { docId: expect.any(String), relPath: file },
    expect.stringContaining('no room for the moved-aside name'),
  );
  expect(await onDisk(join(sandbox.folder, file))).toBeNull();
  expect(await livePageNames(host)).toEqual(['b.md']);
  await expectNothingHeld(host);
  expect(await recoveryVersions(host)).toContain(EDITED);
  expect(readdirSync(sandbox.folder).filter((name) => isPublicationArtifactOf(name, file))).toEqual(
    [],
  );
  expect(entriesIn(sandbox.folder)).toEqual(['b.md']);
});

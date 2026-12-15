import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { PinoLogger } from '@inkeep/openknowledge-server';
import { connectFetchMcpClient, waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { changeAfterBirth } from '../../daemon/src/file-birth.test-helper.ts';
import {
  call,
  documentContent,
  documentIdOf,
  type FolderHostSandbox,
  fileActions,
  fileIdAt,
  livePageNames,
  makeFolderHostSandbox,
  rootFolders,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost, LocalFolderHostOptions } from './local-folder.ts';

type OsTrash = NonNullable<LocalFolderHostOptions['osTrash']>;

const map = randomBytes(64);
const beach = randomBytes(10_000);
const scan = randomBytes(777);
const intruder = randomBytes(33);
const NOTES = '# Notes\n\n![Map](map.png)\n';
const PAGE = '# Page\n';
const ALL_ATTACHMENTS = ['kept/scan.pdf', 'trip/map.png', 'trip/photos/beach.jpg'];

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

interface Brain {
  readonly sandbox: FolderHostSandbox;
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly journal: () => Promise<string[]>;
}

async function boot(
  options: Partial<LocalFolderHostOptions> = {},
  extra: Readonly<Record<string, Buffer | string>> = {},
  beforeStart: (folder: string) => void = () => undefined,
): Promise<Brain> {
  const sandbox = await makeFolderHostSandbox({}, 'ok-byte-journal-');
  sandboxes.push(sandbox);
  const files: Record<string, Buffer | string> = {
    'trip/notes.md': NOTES,
    'trip/map.png': map,
    'trip/photos/beach.jpg': beach,
    'kept/page.md': PAGE,
    'kept/scan.pdf': scan,
    ...extra,
  };
  for (const [relPath, bytes] of Object.entries(files)) {
    const path = join(sandbox.folder, relPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  }
  if (process.platform === 'linux') await changeAfterBirth(sandbox.folder);
  beforeStart(sandbox.folder);
  const host = await sandbox.start(options);
  await host.opening;
  await host.localBrain.files.reconcile();
  const root = join(sandbox.root, 'state', 'brains', host.localBrain.project.projectId, 'trash');
  return {
    sandbox,
    host,
    folder: sandbox.folder,
    journal: async () => (await readdir(root).catch(() => [])).sort(),
  };
}

const deletePath = (
  host: LocalFolderHost,
  target: Parameters<ReturnType<typeof fileActions>['delete']>[0],
) => fileActions(host).delete(target);
const restore = (host: LocalFolderHost, id: string) =>
  call(host, 'POST', `trash/${encodeURIComponent(id)}/restore`, {});
const deleteForGood = (host: LocalFolderHost, id: string) =>
  call(host, 'DELETE', `trash/${encodeURIComponent(id)}`, {});
const emptyTrash = (host: LocalFolderHost) => call(host, 'DELETE', 'trash', {});
const listTrash = async (host: LocalFolderHost) => (await call(host, 'GET', 'trash')).body;
const trashed = async (host: LocalFolderHost): Promise<string[]> =>
  (await listTrash(host)).items.map(
    (entry: { kind: string; path: string }) => `${entry.kind}:${entry.path}`,
  );

const attachments = (host: LocalFolderHost): string[] =>
  host.localBrain.storage.docRegistry
    .folderGraph()
    .flatMap((entry) => (entry.assets ?? []).map((asset) => asset.path))
    .sort();

const absent = (path: string) => expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });

async function filesUnder(path: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const walk = async (at: string): Promise<void> => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const child = join(at, entry.name);
      if (entry.isDirectory()) await walk(child);
      else found[relative(path, child)] = (await readFile(child)).toString('base64');
    }
  };
  await walk(path);
  return found;
}

interface Handoff {
  readonly leaf: string;
  readonly files: Record<string, string>;
}

function recordingOsTrash(answer: 'moved' | 'failed' = 'moved') {
  const handed: Handoff[] = [];
  const osTrash: OsTrash = async (path) => {
    handed.push({ leaf: basename(path), files: await filesUnder(dirname(path)) });
    if (answer === 'failed')
      return { kind: 'failed', helper: '/usr/bin/trash', error: new Error('helper refused') };
    await rm(path, { recursive: true, force: true });
    return { kind: 'moved' };
  };
  return { osTrash, leaves: () => handed.map(({ leaf }) => leaf).sort(), handed };
}

async function execAsAgent(host: LocalFolderHost, command: string) {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({ name: 'exec', arguments: { command } });
    expect(result.isError, JSON.stringify(result)).not.toBe(true);
  } finally {
    await client.close();
  }
}

async function settled(brain: Brain): Promise<void> {
  expect(await brain.host.settleProjection(10_000)).toBe(true);
  await brain.host.localBrain.files.reconcile();
}

async function untilJournalHolds(brain: Brain, rows: number): Promise<void> {
  await waitWithinTestBudget(
    `the journal holding ${rows} attachments`,
    async () => {
      await brain.host.localBrain.files.reconcile();
      return (await brain.journal()).length === rows;
    },
    { timeoutMs: 30_000 },
  );
}

function eraseEvents(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls
    .map(([data]) => data as Record<string, unknown>)
    .filter((data) => data?.event === 'byte-journal.erase');
}

test('an attachment delete the catalog refuses leaves the file in place and the attachment live', async () => {
  const brain = await boot();
  vi.spyOn(brain.host.localBrain.storage.docRegistry, 'deleteAssetRecord').mockResolvedValue({
    ok: false,
    reason: 'not-found',
  });

  const deleted = await deletePath(brain.host, { kind: 'asset', path: 'trip/map.png' });

  expect(deleted).toMatchObject({
    status: 404,
    body: {
      code: 'NOT_FOUND',
      data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
    },
  });
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(attachments(brain.host)).toEqual(ALL_ATTACHMENTS);
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an attachment delete whose catalog delete throws leaves the file in place and passes the failure on', async () => {
  const brain = await boot();
  vi.spyOn(brain.host.localBrain.storage.docRegistry, 'deleteAssetRecord').mockRejectedValue(
    new Error('catalog down'),
  );

  const deleted = await deletePath(brain.host, { kind: 'asset', path: 'trip/map.png' });

  expect(deleted).toMatchObject({
    status: 500,
    body: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
  });
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(attachments(brain.host)).toEqual(ALL_ATTACHMENTS);
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an attachment delete that fails after another file took its path answers 503 uncommitted and leaves that file', async () => {
  const brain = await boot();
  const path = join(brain.folder, 'trip/map.png');
  vi.spyOn(brain.host.localBrain.storage.docRegistry, 'deleteAssetRecord').mockImplementation(
    async () => {
      await writeFile(path, intruder);
      throw new Error('catalog down');
    },
  );

  const deleted = await deletePath(brain.host, { kind: 'asset', path: 'trip/map.png' });

  expect(deleted).toMatchObject({
    status: 503,
    body: {
      code: 'STORAGE_ERROR',
      message:
        "The delete failed, and the attachment at trip/map.png could not be put back. Its only remaining copy is in the brain's trash folder; it returns to trip/map.png once that path is free.",
      data: { committed: false },
    },
  });
  expect(await readFile(path)).toEqual(intruder);
  expect(await brain.journal()).toHaveLength(1);
}, 60_000);

test('a folder deleted while its page’s removal from disk is held still keeps its attachments and restores them byte for byte', async () => {
  const held = new Set<string>(['trip/notes.md']);
  const brain = await boot({ holdPublication: (relPath) => held.has(relPath) });

  const deleted = await deletePath(brain.host, { kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await untilJournalHolds(brain, 2);
  expect(await readFile(join(brain.folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  await absent(join(brain.folder, 'trip/map.png'));
  await absent(join(brain.folder, 'trip/photos/beach.jpg'));
  expect(await trashed(brain.host)).toEqual(['folder:trip']);
  held.clear();
  await settled(brain);
  await absent(join(brain.folder, 'trip'));

  expect(await restore(brain.host, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip', filesMissing: false },
  });
  expect(await brain.host.settleProjection(10_000)).toBe(true);
  expect(await readFile(join(brain.folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(await readFile(join(brain.folder, 'trip/photos/beach.jpg'))).toEqual(beach);
  expect(attachments(brain.host)).toEqual(ALL_ATTACHMENTS);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('a folder delete leaves no directory behind, lists one entry, keeps one journal row per attachment, and restores every file byte for byte', async () => {
  const brain = await boot();

  const deleted = await deletePath(brain.host, { kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await untilJournalHolds(brain, 2);
  await settled(brain);

  await absent(join(brain.folder, 'trip'));
  expect(await trashed(brain.host)).toEqual(['folder:trip']);
  expect(await brain.journal()).toHaveLength(2);
  expect(await restore(brain.host, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip', filesMissing: false },
  });
  expect(await brain.host.settleProjection(10_000)).toBe(true);
  expect(await documentContent(brain.host, 'trip/notes')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(await readFile(join(brain.folder, 'trip/photos/beach.jpg'))).toEqual(beach);
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

function git(folder: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@example.com',
      ...args,
    ],
    {
      cwd: folder,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

test('a folder delete while a Git merge is in progress is refused and deletes nothing', async () => {
  const brain = await boot({}, { 'clash.md': 'base\n' }, (folder) => {
    git(folder, 'init', '-q', '-b', 'main');
    configureTestGitRepository(folder);
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'base');
  });
  const { folder } = brain;
  git(folder, 'checkout', '-q', '-b', 'side');
  await writeFile(join(folder, 'clash.md'), 'side\n');
  git(folder, 'commit', '-q', '-am', 'side');
  git(folder, 'checkout', '-q', 'main');
  await writeFile(join(folder, 'clash.md'), 'main\n');
  git(folder, 'commit', '-q', '-am', 'main');
  expect(() => git(folder, 'merge', '-q', 'side')).toThrow();
  expect((await brain.host.localBrain.files.reconcile()).fenced?.reasons).toContain('MERGE_HEAD');

  const tripId = await fileIdAt(brain.host, 'folder', 'trip');
  const deleted = await call(brain.host, 'DELETE', `folders/${encodeURIComponent(tripId)}`);

  expect(deleted).toMatchObject({
    status: 409,
    body: {
      code: 'GIT_OPERATION_IN_PROGRESS',
      message:
        'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder trip to the trash, since a Git operation is in progress in the brain. Delete trip again once it ends.',
      data: { committed: false },
    },
  });
  expect(await readFile(join(folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  expect(await readFile(join(folder, 'trip/map.png'))).toEqual(map);
  expect(await readFile(join(folder, 'trip/photos/beach.jpg'))).toEqual(beach);
  expect(await livePageNames(brain.host)).toEqual(['clash.md', 'notes.md', 'page.md']);
  expect(attachments(brain.host)).toEqual(ALL_ATTACHMENTS);
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('a restore while a Git merge is stopped on a conflict is refused as a folder sync pause and restores nothing', async () => {
  const brain = await boot({}, { 'clash.md': 'base\n' }, (folder) => {
    git(folder, 'init', '-q', '-b', 'main');
    configureTestGitRepository(folder);
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'base');
  });
  const { folder } = brain;
  const deleted = await deletePath(brain.host, { kind: 'folder', path: 'trip' });
  expect(deleted.status).toBe(200);
  await untilJournalHolds(brain, 2);
  await settled(brain);
  await absent(join(folder, 'trip'));
  const [entry] = (await listTrash(brain.host)).items;
  git(folder, 'checkout', '-q', '-b', 'side');
  await writeFile(join(folder, 'clash.md'), 'side\n');
  git(folder, 'commit', '-q', '-am', 'side');
  git(folder, 'checkout', '-q', 'main');
  await writeFile(join(folder, 'clash.md'), 'main\n');
  git(folder, 'commit', '-q', '-am', 'main');
  expect(() => git(folder, 'merge', '-q', 'side')).toThrow();
  expect((await brain.host.localBrain.files.reconcile()).fenced?.reasons).toContain('MERGE_HEAD');

  const restored = await restore(brain.host, entry.id);

  expect(restored).toMatchObject({
    status: 409,
    body: {
      code: 'GIT_OPERATION_IN_PROGRESS',
      message:
        "Folder sync is paused. Restoring from the trash isn't available while folder sync is paused: a Git operation is in progress (MERGE_HEAD); finish or abort it.",
      data: { committed: false },
    },
  });
  await absent(join(folder, 'trip'));
  expect(await trashed(brain.host)).toEqual(['folder:trip']);
}, 60_000);

test('an agent rm of an attachment leaves an entry that restores its bytes exactly', async () => {
  const brain = await boot();

  await execAsAgent(brain.host, 'rm kept/scan.pdf');
  await waitWithinTestBudget(
    'the removed attachment reaching the trash',
    async () => (await trashed(brain.host)).includes('asset:kept/scan.pdf'),
    { timeoutMs: 30_000 },
  );
  await absent(join(brain.folder, 'kept/scan.pdf'));
  const [entry] = (await listTrash(brain.host)).items;

  expect(await restore(brain.host, entry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'kept/scan.pdf', filesMissing: false },
  });
  expect(await readFile(join(brain.folder, 'kept/scan.pdf'))).toEqual(scan);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an agent rm -r of a folder leaves an entry that restores its page and attachments exactly', async () => {
  const brain = await boot();

  await execAsAgent(brain.host, 'rm -r trip');
  await waitWithinTestBudget(
    'the removed folder reaching the trash',
    async () =>
      (await trashed(brain.host)).includes('folder:trip') && (await brain.journal()).length > 0,
    { timeoutMs: 30_000 },
  );
  await absent(join(brain.folder, 'trip'));
  const entries = (await listTrash(brain.host)).items;
  expect(entries.map((entry: { path: string }) => entry.path)).toEqual(['trip']);

  expect(await restore(brain.host, entries[0].id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip', filesMissing: false },
  });
  expect(await brain.host.settleProjection(10_000)).toBe(true);
  expect(await documentContent(brain.host, 'trip/notes')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(await readFile(join(brain.folder, 'trip/photos/beach.jpg'))).toEqual(beach);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('a permanent folder delete hands each of the folder’s attachments to the system trash and keeps no entry', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash });

  const notes = await documentIdOf(brain.host, 'trip/notes.md');

  const deleted = await deletePath(brain.host, {
    kind: 'folder',
    path: 'trip',
    permanent: true,
    includeDeleted: true,
  });

  expect(deleted).toMatchObject({ status: 200, body: { folder: { path: 'trip' } } });
  expect(deleted.body.deleted.filter(({ kind }: { kind: string }) => kind === 'document')).toEqual([
    { kind: 'document', documentId: notes },
  ]);
  expect(deleted.body).toHaveProperty('trashEntry', null);
  await waitWithinTestBudget(
    'both attachments handed to the system trash',
    async () => {
      await brain.host.localBrain.files.reconcile();
      return stub.handed.length === 2;
    },
    { timeoutMs: 30_000 },
  );
  await settled(brain);
  expect(stub.leaves()).toEqual(['beach.jpg', 'map.png']);
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
  await absent(join(brain.folder, 'trip'));
}, 60_000);

test('emptying the trash hands each entry’s bytes to the system trash once', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash });
  expect((await deletePath(brain.host, { kind: 'folder', path: 'trip' })).status).toBe(200);
  expect((await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' })).status).toBe(200);
  await untilJournalHolds(brain, 3);

  expect(await emptyTrash(brain.host)).toMatchObject({ status: 200, body: { removed: 2 } });
  await brain.host.localBrain.byteJournal.reconcile();

  expect(stub.leaves()).toEqual(['beach.jpg', 'map.png', 'scan.pdf']);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('deleting one entry for good hands its bytes off once and keeps the other entry', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash });
  const asset = await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' });
  expect((await deletePath(brain.host, { kind: 'asset', path: 'trip/map.png' })).status).toBe(200);

  expect(await deleteForGood(brain.host, asset.body.trashEntry.id)).toMatchObject({ status: 200 });
  await brain.host.localBrain.byteJournal.reconcile();

  expect(stub.leaves()).toEqual(['scan.pdf']);
  expect(await trashed(brain.host)).toEqual(['asset:trip/map.png']);
  expect(await brain.journal()).toHaveLength(1);
}, 60_000);

test('an entry whose lifetime runs out hands its bytes off once', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash, trashLifetimeMs: 1_000 });
  expect((await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' })).status).toBe(200);

  await waitWithinTestBudget('the expired entry handed off', () => stub.handed.length > 0, {
    timeoutMs: 30_000,
  });
  await brain.host.localBrain.byteJournal.reconcile();

  expect(stub.leaves()).toEqual(['scan.pdf']);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an attachment deleted permanently hands its bytes off once and keeps nothing', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash });

  expect(
    await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf', permanent: true }),
  ).toMatchObject({ status: 200, body: { asset: { path: 'kept/scan.pdf' }, trashEntry: null } });
  await brain.host.localBrain.byteJournal.reconcile();

  expect(stub.leaves()).toEqual(['scan.pdf']);
  await absent(join(brain.folder, 'kept/scan.pdf'));
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('a system trash that fails makes the journal delete the bytes itself', async () => {
  const stub = recordingOsTrash('failed');
  const brain = await boot({ osTrash: stub.osTrash });
  expect((await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' })).status).toBe(200);

  expect(await emptyTrash(brain.host)).toMatchObject({ status: 200, body: { removed: 1 } });
  await brain.host.localBrain.byteJournal.reconcile();

  expect(stub.leaves()).toEqual(['scan.pdf']);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('a folder delete leaves the files OpenKnowledge ignores where they are, keeps the folder hidden across a restart, and its restore returns the page and attachments beside them', async () => {
  const moduleCode = 'module.exports = 42;\n';
  const head = 'ref: refs/heads/main\n';
  const debug = 'debug output\n';
  const brain = await boot(
    {},
    {
      '.gitignore': '*.log\n',
      'trip/node_modules/pkg/index.js': moduleCode,
      'trip/vendor/lib/.git/HEAD': head,
      'trip/debug.log': debug,
    },
  );
  const ignored = async () => ({
    module: await readFile(join(brain.folder, 'trip/node_modules/pkg/index.js'), 'utf8'),
    head: await readFile(join(brain.folder, 'trip/vendor/lib/.git/HEAD'), 'utf8'),
    debug: await readFile(join(brain.folder, 'trip/debug.log'), 'utf8'),
  });
  const untouched = { module: moduleCode, head, debug };

  const deleted = await deletePath(brain.host, { kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await untilJournalHolds(brain, 2);
  await settled(brain);

  expect(await ignored()).toEqual(untouched);
  await absent(join(brain.folder, 'trip/notes.md'));
  await absent(join(brain.folder, 'trip/map.png'));
  await absent(join(brain.folder, 'trip/photos/beach.jpg'));
  expect(await rootFolders(brain.host)).toEqual(['kept']);

  await brain.host.close();
  const again = await brain.sandbox.start({});
  await again.opening;
  await again.localBrain.files.reconcile();
  expect(await rootFolders(again)).toEqual(['kept']);
  expect(await ignored()).toEqual(untouched);

  expect(await restore(again, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip', filesMissing: false },
  });
  expect(await again.settleProjection(10_000)).toBe(true);
  expect(await rootFolders(again)).toEqual(['kept', 'trip']);
  expect(await readFile(join(brain.folder, 'trip/notes.md'), 'utf8')).toBe(NOTES);
  expect(await readFile(join(brain.folder, 'trip/map.png'))).toEqual(map);
  expect(await readFile(join(brain.folder, 'trip/photos/beach.jpg'))).toEqual(beach);
  expect(await ignored()).toEqual(untouched);
}, 90_000);

test('a folder entry that ends hands each attachment to the system trash once and leaves the ignored files where they are', async () => {
  const stub = recordingOsTrash();
  const moduleCode = 'module.exports = 42;\n';
  const brain = await boot(
    { osTrash: stub.osTrash },
    { 'trip/node_modules/pkg/index.js': moduleCode },
  );
  const deleted = await deletePath(brain.host, { kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await untilJournalHolds(brain, 2);

  expect(await deleteForGood(brain.host, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
  });
  await brain.host.localBrain.byteJournal.reconcile();
  await settled(brain);

  expect(
    stub.handed
      .map(({ leaf, files }) => ({ leaf, files }))
      .sort((a, b) => a.leaf.localeCompare(b.leaf)),
  ).toEqual([
    { leaf: 'beach.jpg', files: { 'beach.jpg': beach.toString('base64') } },
    { leaf: 'map.png', files: { 'map.png': map.toString('base64') } },
  ]);
  expect(await readFile(join(brain.folder, 'trip/node_modules/pkg/index.js'), 'utf8')).toBe(
    moduleCode,
  );
  expect(await trashed(brain.host)).toEqual([]);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an attachment restored onto a file the catalog does not know leaves that file untouched, keeps its bytes in the journal, and a retried restore puts them back once the way is clear', async () => {
  let plant: (() => Promise<void>) | undefined;
  const brain = await boot({
    eraseHooks: {
      pauseAfterCatalogRestore: async () => {
        const planting = plant;
        plant = undefined;
        await planting?.();
      },
    },
  });
  const path = join(brain.folder, 'trip/map.png');
  const deleted = await deletePath(brain.host, { kind: 'asset', path: 'trip/map.png' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  plant = () => writeFile(path, intruder);

  expect(await restore(brain.host, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip/map.png', filesMissing: true },
  });
  expect(plant).toBeUndefined();
  expect(await readFile(path)).toEqual(intruder);
  expect(await brain.journal()).toHaveLength(1);

  await brain.host.localBrain.files.reconcile();
  await rm(path);
  await brain.host.localBrain.files.reconcile();
  expect(await restore(brain.host, deleted.body.trashEntry.id)).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip/map.png', filesMissing: false },
  });
  expect(await readFile(path)).toEqual(map);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('an attachment whose lifetime ended restores nothing and its bytes are handed off', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash, trashLifetimeMs: 1_000 });
  const deleted = await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await waitWithinTestBudget('the expired entry handed off', () => stub.handed.length > 0, {
    timeoutMs: 30_000,
  });

  expect(await restore(brain.host, deleted.body.trashEntry.id)).toMatchObject({ status: 404 });
  await absent(join(brain.folder, 'kept/scan.pdf'));
  expect(stub.leaves()).toEqual(['scan.pdf']);
  expect(await brain.journal()).toEqual([]);
}, 60_000);

test('each handed-off entry logs one erase event with counts and no path or name', async () => {
  const stub = recordingOsTrash();
  const brain = await boot({ osTrash: stub.osTrash });
  expect((await deletePath(brain.host, { kind: 'folder', path: 'trip' })).status).toBe(200);
  expect((await deletePath(brain.host, { kind: 'asset', path: 'kept/scan.pdf' })).status).toBe(200);
  await untilJournalHolds(brain, 3);
  const infos = vi.spyOn(PinoLogger.prototype, 'info');

  expect(await emptyTrash(brain.host)).toMatchObject({ status: 200, body: { removed: 2 } });
  await brain.host.localBrain.byteJournal.reconcile();

  const moved = { event: 'byte-journal.erase', fate: 'system-trash', reason: 'moved' };
  expect(eraseEvents(infos).sort((a, b) => Number(a.bytes) - Number(b.bytes))).toEqual([
    { ...moved, bytes: 64 },
    { ...moved, bytes: 777 },
    { ...moved, bytes: 10_000 },
  ]);
}, 60_000);

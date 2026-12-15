import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DiskLinkFs } from '@inkeep/openknowledge-daemon';
import { getLogger } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { createManualClock, type ManualClock } from '../../server/src/watcher-clock.test-helper.ts';
import { installWatcherClock } from '../../server/src/watcher-clock.ts';
import { recordedContentUnder } from './folder-projector.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const attribution = { actor: 'link-test', session: 'link-test', summary: undefined };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Runtime = Awaited<ReturnType<typeof openLocalBrainRuntime>>;

async function openBrain(
  files: Record<string, string>,
  holdPublication?: (relPath: string) => boolean,
  links: Record<string, string> = {},
  diskLinkFs?: DiskLinkFs,
): Promise<{ readonly folder: string; readonly runtime: Runtime; readonly clock: ManualClock }> {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-links-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  for (const [relPath, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, relPath)), { recursive: true });
    await writeFile(join(folder, relPath), content);
  }
  for (const [relPath, target] of Object.entries(links)) {
    await mkdir(dirname(join(folder, relPath)), { recursive: true });
    await symlink(target, join(folder, relPath));
  }
  const clock = createManualClock();
  cleanups.push(installWatcherClock(clock));
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
    ...(holdPublication === undefined ? {} : { holdPublication }),
    ...(diskLinkFs === undefined ? {} : { diskLinkFs }),
  });
  cleanups.push(() => runtime.close());
  return { folder, runtime, clock };
}

async function link(runtime: Runtime, path: string, target: string): Promise<void> {
  expect(
    await runtime.storage.docRegistry.createSymlink({ path, target, attribution }),
    path,
  ).toMatchObject({ ok: true });
}

async function linkText(folder: string, relPath: string): Promise<string | undefined> {
  try {
    return await readlink(join(folder, relPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function present(folder: string, relPath: string): Promise<boolean> {
  try {
    await lstat(join(folder, relPath));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function custodyTargets(runtime: Runtime): Promise<Record<string, string>> {
  const rows = (
    await runtime.project.db.query<{ rel_path: string; target: string }>(
      'SELECT rel_path, target FROM symlink_custody ORDER BY rel_path',
    )
  ).rows;
  return Object.fromEntries(rows.map(({ rel_path, target }) => [rel_path, target]));
}

function linkRows(runtime: Runtime): Array<{ path: string; target: string }> {
  return runtime.storage.docRegistry.listSymlinks().map(({ path, target }) => ({ path, target }));
}

function catalogPathsUnder(runtime: Runtime, ...prefixes: string[]): string[] {
  return runtime.storage.docRegistry
    .catalogSnapshot()
    .map((entry) => entry.path)
    .filter((path) => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)))
    .sort();
}

const SKILL = '---\nname: s\ndescription: A skill.\n---\n# S\n';

async function subtreeDelete(runtime: Runtime, name: string): Promise<void> {
  expect(
    await runtime.storage.docRegistry.delete({
      scope: 'subtree',
      path: name as DocumentPath,
      attribution,
      permanent: true,
    }),
  ).toMatchObject({ ok: true });
}

test('a link made in a local brain reaches the folder as a symlink without waiting for a periodic pass', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' });

  await link(runtime, 'notes', 'docs');
  await link(runtime, 'gone', 'missing');
  await link(runtime, 'docs/alias.md', 'a.md');

  await vi.waitFor(
    async () => {
      expect(await linkText(folder, 'notes')).toBe('docs');
      expect(await linkText(folder, 'gone')).toBe('missing');
      expect(await linkText(folder, 'docs/alias.md')).toBe('a.md');
    },
    { timeout: 15_000, interval: 50 },
  );
  expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
  expect((await readdir(join(folder, 'docs'))).sort()).toEqual(['a.md', 'alias.md']);
  expect(await custodyTargets(runtime)).toEqual({
    'docs/alias.md': 'a.md',
    gone: 'missing',
    notes: 'docs',
  });
  expect(
    await runtime.project.db.transaction((tx) =>
      recordedContentUnder(tx, runtime.project.projectId, runtime.project.bindingId, 'docs'),
    ),
  ).toContainEqual({ relPath: 'docs/alias.md', folder: false, ownerAt: 'docs' });
});

test('a folder link refused as a symlink lands as a junction that intake and later passes read as the same link', async () => {
  const refused: string[] = [];
  const diskLinkFs: DiskLinkFs = {
    lstat: (path) => lstatSync(path, { bigint: true }),
    readlink: (path) => readlinkSync(path),
    mkdir: (path) => mkdirSync(path),
    unlink: (path) => unlinkSync(path),
    symlink: (target, path, type) => {
      if (type !== 'junction') {
        refused.push(type);
        throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
      }
      symlinkSync(target, path, type);
    },
  };
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' }, undefined, {}, diskLinkFs);
  await runtime.files.reconcile();

  await link(runtime, 'notes', 'docs');
  await vi.waitFor(async () => expect(await linkText(folder, 'notes')).toBe(join(folder, 'docs')), {
    timeout: 15_000,
    interval: 50,
  });
  const written = (await lstat(join(folder, 'notes'))).ino;
  await runtime.files.reconcile();
  const pass = await runtime.files.reconcile();

  expect(refused).toEqual(['dir']);
  expect(pass.heldNames ?? []).toEqual([]);
  expect((await lstat(join(folder, 'notes'))).ino).toBe(written);
  expect(await linkText(folder, 'notes')).toBe(join(folder, 'docs'));
  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);
  expect(catalogPathsUnder(runtime, 'notes')).toEqual([]);
  expect(
    (
      await runtime.project.db.query<{ disk_form: string; disk_target: string }>(
        'SELECT disk_form, disk_target FROM symlink_custody',
      )
    ).rows,
  ).toEqual([{ disk_form: 'junction', disk_target: join(folder, 'docs') }]);
  expect(await readFile(join(folder, 'notes', 'a.md'), 'utf8')).toBe('# A\n');
  await expect(runtime.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');
});

test('a file link refused as a symlink lands as a managed copy that intake leaves alone, whose edit reaches the target and which follows the target', async () => {
  const refused: string[] = [];
  const diskLinkFs: DiskLinkFs = {
    lstat: (path) => lstatSync(path, { bigint: true }),
    readlink: (path) => readlinkSync(path),
    mkdir: (path) => mkdirSync(path),
    unlink: (path) => unlinkSync(path),
    symlink: (_target, _path, type) => {
      refused.push(type);
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    },
  };
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' }, undefined, {}, diskLinkFs);
  await runtime.files.reconcile();
  const copy = () => readFile(join(folder, 'top.md'), 'utf8');

  await link(runtime, 'top.md', 'docs/a.md');
  await vi.waitFor(async () => expect(await copy()).toBe('# A\n'), {
    timeout: 15_000,
    interval: 50,
  });
  await runtime.files.reconcile();
  const pass = await runtime.files.reconcile();

  expect(refused).toEqual(['file']);
  expect((await lstat(join(folder, 'top.md'))).isFile()).toBe(true);
  expect(pass.heldNames ?? []).toEqual([]);
  expect(linkRows(runtime)).toEqual([{ path: 'top.md', target: 'docs/a.md' }]);
  expect(catalogPathsUnder(runtime, 'top', 'top.md')).toEqual([]);
  expect(
    (await runtime.project.db.query<{ disk_form: string }>('SELECT disk_form FROM symlink_custody'))
      .rows,
  ).toEqual([{ disk_form: 'managed-copy' }]);

  await writeFile(join(folder, 'top.md'), '# A, edited through the copy\n');
  await runtime.files.reconcile();
  await runtime.files.reconcile();
  expect(await readFile(join(folder, 'docs/a.md'), 'utf8')).toBe('# A, edited through the copy\n');
  expect(await readThroughApp(runtime, storedDocumentPath('docs/a.md'))).toBe(
    '# A, edited through the copy\n',
  );
  expect(catalogPathsUnder(runtime, 'top', 'top.md')).toEqual([]);

  await writeFile(join(folder, 'docs/a.md'), '# A, changed at its own path\n');
  await runtime.files.reconcile();
  await runtime.files.reconcile();
  expect(await copy()).toBe('# A, changed at its own path\n');
  expect(linkRows(runtime)).toEqual([{ path: 'top.md', target: 'docs/a.md' }]);
  await expect(runtime.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');
});

test('intake treats a symlink the projector wrote as settled', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' });
  await link(runtime, 'notes', 'docs');
  await link(runtime, 'docs/alias.md', 'a.md');
  await runtime.files.reconcile();
  expect(await linkText(folder, 'notes')).toBe('docs');
  const written = (await lstat(join(folder, 'notes'))).ino;

  const pass = await runtime.files.reconcile();

  expect(pass.heldNames ?? []).toEqual([]);
  expect(pass.conflicts).toEqual([]);
  expect((await lstat(join(folder, 'notes'))).ino).toBe(written);
  expect(runtime.storage.docRegistry.listSymlinks().map(({ path }) => path)).toEqual([
    'docs/alias.md',
    'notes',
  ]);
  expect(
    runtime.storage.docRegistry
      .catalogSnapshot()
      .map((entry) => entry.path)
      .filter((path) => path.startsWith('notes')),
  ).toEqual([]);
  await expect(runtime.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');
});

test('deleting a link row removes the symlink and leaves its target, dangling links included', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n', 'docs/sub/b.md': '# B\n' });
  await link(runtime, 'notes', 'docs');
  await link(runtime, 'gone', 'missing');
  await runtime.files.reconcile();
  expect(await linkText(folder, 'notes')).toBe('docs');
  expect(await linkText(folder, 'gone')).toBe('missing');

  for (const path of ['notes', 'gone'])
    expect(await runtime.storage.docRegistry.removeSymlink({ path, attribution })).toMatchObject({
      ok: true,
    });
  await runtime.files.reconcile();

  expect(await present(folder, 'notes')).toBe(false);
  expect(await present(folder, 'gone')).toBe(false);
  expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
  expect(await readFile(join(folder, 'docs', 'sub', 'b.md'), 'utf8')).toBe('# B\n');
  expect(await custodyTargets(runtime)).toEqual({});
});

test('a folder that becomes a link loses its Finder junk and gets the link', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n', 'old/x.md': '# X\n' });
  await writeFile(join(folder, 'old', '.DS_Store'), 'finder');

  await subtreeDelete(runtime, 'old');
  await link(runtime, 'old', 'docs');
  await runtime.files.reconcile();

  expect(await linkText(folder, 'old')).toBe('docs');
  expect(await present(folder, 'docs/.DS_Store')).toBe(false);
  expect((await readdir(join(folder, 'docs'))).sort()).toEqual(['a.md']);
});

test('a file the brain still holds is moved to the sync trash before the link is written', async () => {
  const { folder, runtime } = await openBrain(
    { 'docs/a.md': '# A\n', 'old/x.md': '# X\n' },
    (relPath) => relPath === 'old/x.md',
  );
  const info = vi.spyOn(getLogger('local-links'), 'info');

  await subtreeDelete(runtime, 'old');
  await link(runtime, 'old', 'docs');
  await runtime.files.reconcile();

  expect(await linkText(folder, 'old')).toBe('docs');
  const trashed = join(runtime.project.stateDirectory, 'sync-trash');
  const [entry] = await readdir(trashed);
  expect(entry).toBeDefined();
  const trashedTo = join(trashed, entry ?? '', 'old', 'x.md');
  expect(await readFile(trashedTo, 'utf8')).toBe('# X\n');
  expect(info).toHaveBeenCalledWith(
    { relPath: 'old/x.md', trashedTo },
    'Content a link replaced was moved to the sync trash',
  );
});

test('a file the brain does not have keeps the folder and holds the link, logged once', async () => {
  const { folder, runtime } = await openBrain({
    '.gitignore': 'old/secret.txt\n',
    'docs/a.md': '# A\n',
    'old/x.md': '# X\n',
  });
  await writeFile(join(folder, 'old', 'secret.txt'), 'only here');
  const warn = vi.spyOn(getLogger('local-projector'), 'warn');

  await subtreeDelete(runtime, 'old');
  await link(runtime, 'old', 'docs');
  await runtime.files.reconcile();
  await runtime.files.reconcile();

  expect((await lstat(join(folder, 'old'))).isDirectory()).toBe(true);
  expect(await readFile(join(folder, 'old', 'secret.txt'), 'utf8')).toBe('only here');
  expect(await custodyTargets(runtime)).toEqual({});
  const holds = warn.mock.calls.filter(
    ([, message]) =>
      message === 'A link was not written over a folder holding files the project does not have',
  );
  expect(holds).toEqual([
    [
      { relPath: 'old', unbacked: ['old/secret.txt'] },
      'A link was not written over a folder holding files the project does not have',
    ],
  ]);
});

test('a link replaced by a folder at the same path becomes that folder in one pass', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' });
  await link(runtime, 'notes', 'docs');
  await runtime.files.reconcile();
  expect(await linkText(folder, 'notes')).toBe('docs');

  expect(
    await runtime.storage.docRegistry.removeSymlink({ path: 'notes', attribution }),
  ).toMatchObject({ ok: true });
  expect(
    await runtime.storage.docRegistry.createFolder({ path: 'notes' as DocumentPath, attribution }),
  ).toMatchObject({ ok: true });
  await runtime.files.reconcile();

  expect((await lstat(join(folder, 'notes'))).isDirectory()).toBe(true);
  expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
});

test('a folder opened with symlinks in it holds one link row per symlink after its first sync', async () => {
  const { folder, runtime } = await openBrain(
    { 'docs/a.md': '# A\n', '.agents/skills/s/SKILL.md': SKILL },
    undefined,
    { '.claude/skills': '../.agents/skills', notes: 'docs', 'docs/alias.md': 'a.md' },
  );

  const pass = await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([
    { path: '.claude/skills', target: '../.agents/skills' },
    { path: 'docs/alias.md', target: 'a.md' },
    { path: 'notes', target: 'docs' },
  ]);
  expect(catalogPathsUnder(runtime, 'notes', '.claude/skills')).toEqual([]);
  expect(pass.heldNames ?? []).toEqual([]);
  expect(await custodyTargets(runtime)).toEqual({
    '.claude/skills': '../.agents/skills',
    'docs/alias.md': 'a.md',
    notes: 'docs',
  });
  expect(await linkText(folder, 'notes')).toBe('docs');
  await expect(runtime.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');
});

const SAFETY_PASS_CEILING_MS = 30_000;

function linkRefusals(warn: { mock: { calls: unknown[][] } }): unknown[][] {
  return warn.mock.calls.filter(
    ([, message]) => message === 'A symlink in the folder is not synced as a link',
  );
}

test('a symlink made in the folder becomes one link row and later passes leave it alone', async () => {
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n', 'docs/sub/b.md': '# B\n' });
  await runtime.files.reconcile();

  await symlink('docs', join(folder, 'notes'));
  await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);
  expect(catalogPathsUnder(runtime, 'notes')).toEqual([]);
  const made = (await lstat(join(folder, 'notes'))).ino;
  const pass = await runtime.files.reconcile();
  expect(pass.heldNames ?? []).toEqual([]);
  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);
  expect((await lstat(join(folder, 'notes'))).ino).toBe(made);
  expect(await custodyTargets(runtime)).toEqual({ notes: 'docs' });
});

test('deleting a synced symlink on disk deletes its row and leaves the target', async () => {
  const { folder, runtime } = await openBrain(
    { 'docs/a.md': '# A\n', 'docs/sub/b.md': '# B\n' },
    undefined,
    { notes: 'docs' },
  );
  await runtime.files.reconcile();
  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);

  await rm(join(folder, 'notes'));
  await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([]);
  expect(await present(folder, 'notes')).toBe(false);
  expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
  expect(await readFile(join(folder, 'docs', 'sub', 'b.md'), 'utf8')).toBe('# B\n');
  expect(catalogPathsUnder(runtime, 'docs')).toEqual(['docs/a.md', 'docs/sub/b.md']);
  expect(await custodyTargets(runtime)).toEqual({});
});

test('a synced skill link deleted on disk after a pass has read the folder links stays deleted, and its row goes', async () => {
  const link = join('.claude', 'skills', 's');
  let deleteAtNextLook: string | undefined;
  const diskLinkFs: DiskLinkFs = {
    lstat: (path) => {
      if (path === deleteAtNextLook) {
        deleteAtNextLook = undefined;
        unlinkSync(path);
      }
      return lstatSync(path, { bigint: true });
    },
    readlink: (path) => readlinkSync(path),
    mkdir: (path) => mkdirSync(path),
    unlink: (path) => unlinkSync(path),
    symlink: (target, path, type) => symlinkSync(target, path, type),
  };
  const { folder, runtime } = await openBrain(
    { '.agents/skills/s/SKILL.md': SKILL },
    undefined,
    { [link]: '../../.agents/skills/s' },
    diskLinkFs,
  );
  await runtime.files.reconcile();
  expect(linkRows(runtime)).toEqual([
    { path: '.claude/skills/s', target: '../../.agents/skills/s' },
  ]);

  await rm(join(folder, '.agents'), { recursive: true });
  deleteAtNextLook = join(folder, link);
  await runtime.files.reconcile();
  expect(deleteAtNextLook).toBeUndefined();
  await runtime.files.reconcile();

  expect(await present(folder, link)).toBe(false);
  expect(await readdir(join(folder, '.claude', 'skills'))).toEqual([]);
  expect(linkRows(runtime)).toEqual([]);
  expect(await custodyTargets(runtime)).toEqual({});
});

test('a symlink leaving the folder or looping stays on disk with no row, is logged once and blocks nothing', async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-links-outside-')));
  cleanups.push(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'secret.md'), '# Outside\n');
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  const { folder, runtime } = await openBrain({ 'docs/a.md': '# A\n' }, undefined, {
    away: outside,
    loop: 'loop',
    notes: 'docs',
  });

  const first = await runtime.files.reconcile();
  const second = await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);
  expect(catalogPathsUnder(runtime, 'away', 'loop')).toEqual([]);
  expect(await readlink(join(folder, 'away'))).toBe(outside);
  expect(await readlink(join(folder, 'loop'))).toBe('loop');
  expect(first.heldNames ?? []).toEqual([]);
  expect(second.heldNames ?? []).toEqual([]);
  expect(linkRefusals(warn)).toEqual([
    [{ relPath: 'away', reason: 'outside' }, 'A symlink in the folder is not synced as a link'],
    [{ relPath: 'loop', reason: 'loop' }, 'A symlink in the folder is not synced as a link'],
  ]);
  await expect(runtime.files.withFilesSettled(async () => 'settled')).resolves.toBe('settled');
});

test('a dangling symlink made on disk becomes a link row on the next periodic pass', async () => {
  const { folder, runtime, clock } = await openBrain({ 'docs/a.md': '# A\n' });
  await runtime.files.reconcile();

  await symlink('missing', join(folder, 'gone'));
  expect(linkRows(runtime)).toEqual([]);
  clock.advance(SAFETY_PASS_CEILING_MS);

  await vi.waitFor(() => expect(linkRows(runtime)).toEqual([{ path: 'gone', target: 'missing' }]), {
    timeout: 15_000,
    interval: 50,
  });
  expect(runtime.storage.docRegistry.symlinkTargetState('gone')).toMatchObject({ broken: true });
});

test('a folder replaced by a symlink on disk loses its pages as disk deletes and becomes the link', async () => {
  const { folder, runtime } = await openBrain({
    'docs/a.md': '# A\n',
    'notes/x.md': '# X\n',
    'notes/sub/y.md': '# Y\n',
  });
  await runtime.files.reconcile();
  expect(catalogPathsUnder(runtime, 'notes')).toEqual(['notes/sub/y.md', 'notes/x.md']);

  await rm(join(folder, 'notes'), { recursive: true });
  await symlink('docs', join(folder, 'notes'));
  await runtime.files.reconcile();

  expect(catalogPathsUnder(runtime, 'notes')).toEqual([]);
  expect(runtime.storage.docRegistry.folderGraph().map(({ path }) => path)).not.toContain('notes');
  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'docs' }]);
  expect(await linkText(folder, 'notes')).toBe('docs');
  expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
});

async function syncTrashLinks(runtime: Runtime): Promise<string[]> {
  const trash = join(runtime.project.stateDirectory, 'sync-trash');
  const entries = await readdir(trash, { recursive: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    const path = join(trash, entry);
    if ((await lstat(path)).isSymbolicLink()) found.push(await readlink(path));
  }
  return found.sort();
}

test('a link changed both in the app and on disk keeps the app row and moves the disk link to the sync trash', async () => {
  const { folder, runtime } = await openBrain(
    { 'docs/a.md': '# A\n', 'other/b.md': '# B\n', 'third/c.md': '# C\n' },
    undefined,
    { notes: 'docs', gone: 'docs' },
  );
  await runtime.files.reconcile();
  expect(linkRows(runtime)).toEqual([
    { path: 'gone', target: 'docs' },
    { path: 'notes', target: 'docs' },
  ]);

  expect(
    await runtime.storage.docRegistry.repointSymlink({
      path: 'notes',
      target: 'other',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await runtime.storage.docRegistry.removeSymlink({ path: 'gone', attribution }),
  ).toMatchObject({ ok: true });
  for (const path of ['notes', 'gone']) {
    await rm(join(folder, path));
    await symlink('third', join(folder, path));
  }
  await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'other' }]);
  expect(await linkText(folder, 'notes')).toBe('other');
  expect(await present(folder, 'gone')).toBe(false);
  expect(await syncTrashLinks(runtime)).toEqual(['third', 'third']);
  expect(await readFile(join(folder, 'third', 'c.md'), 'utf8')).toBe('# C\n');
});

test('a link retargeted only on disk repoints its row', async () => {
  const { folder, runtime } = await openBrain(
    { 'docs/a.md': '# A\n', 'other/b.md': '# B\n' },
    undefined,
    { notes: 'docs' },
  );
  await runtime.files.reconcile();

  await rm(join(folder, 'notes'));
  await symlink('other', join(folder, 'notes'));
  await runtime.files.reconcile();

  expect(linkRows(runtime)).toEqual([{ path: 'notes', target: 'other' }]);
  expect(await custodyTargets(runtime)).toEqual({ notes: 'other' });
  expect(await syncTrashLinks(runtime)).toEqual([]);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a link the daemon cannot read keeps its row while a link after it still syncs',
  async () => {
    const { folder, runtime } = await openBrain(
      { 'docs/a.md': '# A\n', 'other/b.md': '# B\n' },
      undefined,
      { 'locked/notes': '../docs', 'z-notes': 'docs' },
    );
    await runtime.files.reconcile();
    expect(linkRows(runtime)).toEqual([
      { path: 'locked/notes', target: '../docs' },
      { path: 'z-notes', target: 'docs' },
    ]);

    await rm(join(folder, 'z-notes'));
    await symlink('other', join(folder, 'z-notes'));
    await chmod(join(folder, 'locked'), 0o444);
    cleanups.push(() => chmod(join(folder, 'locked'), 0o755));
    expect(() => lstatSync(join(folder, 'locked/notes'))).toThrow(/EACCES/);
    await runtime.files.reconcile();

    expect(linkRows(runtime)).toEqual([
      { path: 'locked/notes', target: '../docs' },
      { path: 'z-notes', target: 'other' },
    ]);
    expect(await custodyTargets(runtime)).toEqual({
      'locked/notes': '../docs',
      'z-notes': 'other',
    });
  },
);

async function readThroughApp(runtime: Runtime, name: DocumentPath): Promise<string> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof runtime.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  try {
    await runtime.storage.collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName: name,
    } as unknown as LoadPayload);
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

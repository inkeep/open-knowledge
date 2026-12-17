import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox(files: Record<string, string>): Promise<{ root: string; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-symlink-holds-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  await writeFile(join(root, 'outside.md'), '# Outside\n');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [relPath, content] of Object.entries(files))
    await writeFile(join(folder, relPath), content);
  return { root, folder };
}

async function boot(root: string, folder: string): Promise<LocalFolderHost> {
  const okCli = join(root, 'ok-cli.mjs');
  await writeFile(okCli, '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    localOpCliArgs: [process.execPath, okCli],
  });
  hosts.push(host);
  return opened(host);
}

function idOf(host: LocalFolderHost, name: DocumentPath): string | undefined {
  return host.localBrain.storage.docRegistry.idForPath(name);
}

async function writeThroughApp(host: LocalFolderHost, path: string, markdown: string) {
  const agent = {
    rawAgentId: undefined,
    suppliedWriterId: undefined,
    displayName: 'Symlink hold test',
    clientName: undefined,
    clientVersion: undefined,
    label: undefined,
    colorSeed: undefined,
  };
  await host.runtime.application.editDocument({
    kind: 'agent-write-md',
    documentPath: path,
    body: { documentPath: path, markdown, position: 'replace' },
    agent,
    actor: 'symlink-hold-test',
    summary: { kind: 'value', value: 'Edit a held page' },
    attribution: { actor: 'symlink-hold-test', session: 'symlink-hold-test', summary: 'Edit' },
  });
}

async function expectLink(path: string, target: string, targetContent: string): Promise<void> {
  expect((await lstat(path)).isSymbolicLink()).toBe(true);
  expect(await readlink(path)).toBe(target);
  expect(await readFile(path, 'utf8')).toBe(targetContent);
}

function linkRows(host: LocalFolderHost): Array<{ path: string; target: string }> {
  return host.localBrain.storage.docRegistry
    .listSymlinks()
    .map(({ path, target }) => ({ path, target }));
}

test.skipIf(process.platform === 'win32')(
  'on a fresh boot a symlink inside the folder becomes a link row and one leaving it stays on disk unsynced, every page loads, nothing waits, and a file put back is taken in',
  async () => {
    const { root, folder } = await sandbox({ 'target.md': '# Target\n', 'welcome.md': '# Hi\n' });
    await symlink('target.md', join(folder, 'linked.md'));
    await symlink('../outside.md', join(folder, 'outside-link.md'));
    const host = await boot(root, folder);

    const pass = await host.localBrain.files.reconcile();
    expect(pass.heldNames).toBeUndefined();
    expect(linkRows(host)).toEqual([{ path: 'linked.md', target: 'target.md' }]);
    expect(idOf(host, storedDocumentPath('linked.md'))).toBeUndefined();
    expect(idOf(host, storedDocumentPath('outside-link.md'))).toBeUndefined();
    expect(idOf(host, storedDocumentPath('target.md'))).toBeDefined();
    expect(idOf(host, storedDocumentPath('welcome.md'))).toBeDefined();
    expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
    await expectLink(join(folder, 'linked.md'), 'target.md', '# Target\n');
    await expectLink(join(folder, 'outside-link.md'), '../outside.md', '# Outside\n');

    await rm(join(folder, 'linked.md'));
    await writeFile(join(folder, 'linked.md'), '# Linked\n');
    await rm(join(folder, 'outside-link.md'));
    await host.localBrain.files.reconcile();
    const released = await host.localBrain.files.reconcile();
    expect(released.heldNames).toBeUndefined();
    expect(linkRows(host)).toEqual([]);
    expect(idOf(host, storedDocumentPath('linked.md'))).toBeDefined();
    expect(await readFile(join(root, 'outside.md'), 'utf8')).toBe('# Outside\n');
    expect(await readFile(join(folder, 'target.md'), 'utf8')).toBe('# Target\n');
    expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
  },
);

test.skipIf(process.platform === 'win32')(
  'a stored page whose file becomes a symlink inside the folder is deleted as a disk delete, the symlink becomes a link row, its target is left as it is, and the file put back is taken in',
  async () => {
    const { root, folder } = await sandbox({
      'note.md': '# Note\n',
      'other.md': '# Other\n',
      'target.md': '# Target\n',
    });
    const host = await boot(root, folder);
    await host.localBrain.files.reconcile();
    expect(idOf(host, storedDocumentPath('note.md'))).toBeDefined();

    await rm(join(folder, 'note.md'));
    await symlink('target.md', join(folder, 'note.md'));
    const linked = await host.localBrain.files.reconcile();
    expect(linked.heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath('note.md'))).toBeUndefined();
    expect(linkRows(host)).toEqual([{ path: 'note.md', target: 'target.md' }]);

    await writeThroughApp(host, 'other.md', '# Other, edited in the app\n');
    await host.localBrain.files.reconcile();
    expect(await readFile(join(folder, 'other.md'), 'utf8')).toBe('# Other, edited in the app\n');
    await expectLink(join(folder, 'note.md'), 'target.md', '# Target\n');

    await rm(join(folder, 'note.md'));
    await writeFile(join(folder, 'note.md'), '# Note, put back\n');
    await host.localBrain.files.reconcile();
    const released = await host.localBrain.files.reconcile();
    expect(released.heldNames).toBeUndefined();
    expect(linkRows(host)).toEqual([]);
    expect(idOf(host, storedDocumentPath('note.md'))).toBeDefined();
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note, put back\n');
    expect(await readFile(join(folder, 'target.md'), 'utf8')).toBe('# Target\n');
  },
);

test.skipIf(process.platform === 'win32')(
  'a symlinked folder leaving the folder is never followed, and a stored folder replaced by one loses its pages as disk deletes while what the link points to is left as it is and nothing waits',
  async () => {
    const { root, folder } = await sandbox({ 'welcome.md': '# Welcome\n' });
    await mkdir(join(folder, 'docs'));
    await writeFile(join(folder, 'docs', 'a.md'), '# A\n');
    await mkdir(join(root, 'elsewhere'));
    await writeFile(join(root, 'elsewhere', 'b.md'), '# B\n');
    await symlink('../elsewhere', join(folder, 'linked'));
    const host = await boot(root, folder);

    const first = await host.localBrain.files.reconcile();
    expect(first.heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath('linked/b.md'))).toBeUndefined();
    expect(linkRows(host)).toEqual([]);
    expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
    expect(idOf(host, storedDocumentPath('docs/a.md'))).toBeDefined();

    await rename(join(folder, 'docs'), join(root, 'real-docs'));
    await symlink('../real-docs', join(folder, 'docs'));
    const replaced = await host.localBrain.files.reconcile();
    expect(replaced.heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath('docs/a.md'))).toBeUndefined();
    expect(linkRows(host)).toEqual([]);

    await writeThroughApp(host, 'welcome.md', '# Welcome, edited in the app\n');
    await host.localBrain.files.reconcile();
    expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe(
      '# Welcome, edited in the app\n',
    );
    expect((await lstat(join(folder, 'docs'))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(folder, 'docs'))).toBe('../real-docs');
    expect(await readFile(join(root, 'real-docs', 'a.md'), 'utf8')).toBe('# A\n');
    expect(await readFile(join(root, 'elsewhere', 'b.md'), 'utf8')).toBe('# B\n');
    expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');

    await rm(join(folder, 'docs'));
    await rename(join(root, 'real-docs'), join(folder, 'docs'));
    await rm(join(folder, 'linked'));
    await host.localBrain.files.reconcile();
    const released = await host.localBrain.files.reconcile();
    expect(released.heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath('docs/a.md'))).toBeDefined();
    expect(await readFile(join(folder, 'docs', 'a.md'), 'utf8')).toBe('# A\n');
    expect(await readFile(join(root, 'elsewhere', 'b.md'), 'utf8')).toBe('# B\n');
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a link whose target cannot be inspected and that stands for nothing stored leaves an outside delete of another page to go through',
  async () => {
    const { root, folder } = await sandbox({ 'kept.md': '# Kept\n', 'gone.md': '# Gone\n' });
    await mkdir(join(root, 'locked', 'inner'), { recursive: true });
    await symlink('../locked/inner', join(folder, 'shut'));
    const host = await boot(root, folder);
    await host.localBrain.files.reconcile();
    expect(idOf(host, storedDocumentPath('gone.md'))).toBeDefined();

    await chmod(join(root, 'locked'), 0o000);
    try {
      await rm(join(folder, 'gone.md'));
      const pass = await host.localBrain.files.reconcile();
      expect(pass.heldNames).toBeUndefined();
      expect(idOf(host, storedDocumentPath('gone.md'))).toBeUndefined();
      expect(idOf(host, storedDocumentPath('kept.md'))).toBeDefined();
    } finally {
      await chmod(join(root, 'locked'), 0o755);
    }
  },
);

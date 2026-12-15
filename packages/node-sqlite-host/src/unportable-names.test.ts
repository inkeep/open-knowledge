import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { fetchBrainListing } from './files-listing.test-helper.ts';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const WINDOWS_ONLY_PAGES = [
  'con.md',
  'What?.md',
  'a:b.md',
  'notes .md',
  'trail..md',
  'bad\u0001.md',
  'con/page.md',
  'What?/page.md',
  'dir./page.md',
  'space /page.md',
];

const WINDOWS_ONLY_TEXT = ['aux.txt', 'nul.txt'];

const WINDOWS_ONLY_ASSETS = ['prn.bin', 'nul.png', 'trail .png'];

async function sandbox(files: readonly string[]): Promise<{ root: string; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-unportable-names-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const relPath of files) await place(folder, relPath);
  return { root, folder };
}

async function place(folder: string, relPath: string): Promise<void> {
  await mkdir(dirname(join(folder, relPath)), { recursive: true });
  await writeFile(
    join(folder, relPath),
    relPath.endsWith('.bin') || relPath.endsWith('.png')
      ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])
      : `# ${relPath}\n`,
  );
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

async function listed(host: LocalFolderHost): Promise<string[]> {
  const { items } = await fetchBrainListing(host.url, { recursive: true });
  return sorted(items.flatMap((item) => (item.kind === 'folder' ? [] : [item.path])));
}

function stored(host: LocalFolderHost, files: readonly string[]): string[] {
  return sorted(files).filter(
    (path) => host.localBrain.storage.docRegistry.idForPath(storedDocumentPath(path)) !== undefined,
  );
}

function sorted(names: readonly string[]): string[] {
  return [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

test('a folder holding names Windows refuses boots and serves every page, folder and file in it', async () => {
  const files = [...WINDOWS_ONLY_PAGES, ...WINDOWS_ONLY_TEXT, ...WINDOWS_ONLY_ASSETS];
  const { root, folder } = await sandbox(files);
  const host = await boot(root, folder);

  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toBeUndefined();
  expect(stored(host, WINDOWS_ONLY_PAGES)).toEqual(sorted(WINDOWS_ONLY_PAGES));
  expect(await listed(host)).toEqual(sorted(['welcome.md', ...files]));
});

test('a name this computer cannot keep is held with its reason while every other file loads, and is taken in once renamed', async () => {
  const held = ['c\\d.md', 'back\\slash/page.md'];
  const { root, folder } = await sandbox([...held, 'What?.md']);
  const host = await boot(root, folder);

  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([
    { relPath: 'back\\slash', hazard: 'backslash', kind: 'folder' },
    { relPath: 'c\\d.md', hazard: 'backslash', kind: 'document' },
  ]);
  expect(stored(host, [...held, 'What?.md', 'welcome.md'])).toEqual(
    sorted(['What?.md', 'welcome.md']),
  );

  await rename(join(folder, 'c\\d.md'), join(folder, 'c-d.md'));
  await rename(join(folder, 'back\\slash'), join(folder, 'back-slash'));
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(stored(host, ['c-d.md', 'back-slash/page.md'])).toEqual(
    sorted(['c-d.md', 'back-slash/page.md']),
  );
});

test('names created or renamed while the host runs never stop a later pass', async () => {
  const { root, folder } = await sandbox(['ordinary.md', 'moved/inside.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();

  for (const relPath of [...WINDOWS_ONLY_PAGES, 'c\\d.md']) await place(folder, relPath);
  await rename(join(folder, 'ordinary.md'), join(folder, 'renamed?.md'));
  await rename(join(folder, 'moved'), join(folder, 'moved.'));
  const first = await host.localBrain.files.reconcile();
  expect(first.heldNames).toEqual([{ relPath: 'c\\d.md', hazard: 'backslash', kind: 'document' }]);

  await writeFile(join(folder, 'welcome.md'), '# Welcome back\n');
  await rename(join(folder, 'renamed?.md'), join(folder, 'renamed:again.md'));
  const second = await host.localBrain.files.reconcile();
  expect(second.heldNames).toEqual([{ relPath: 'c\\d.md', hazard: 'backslash', kind: 'document' }]);
  const kept = ['welcome.md', 'renamed:again.md', 'moved./inside.md', ...WINDOWS_ONLY_PAGES];
  expect(stored(host, kept)).toEqual(sorted(kept));
  expect(stored(host, ['ordinary.md', 'renamed?.md', 'moved/inside.md'])).toEqual([]);
});

test('a stored page or folder renamed on disk to a name this computer cannot keep stays the same document, held, and keeps its id once renamed again', async () => {
  const { root, folder } = await sandbox(['tracked.md', 'notes/inside.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();
  const docs = host.localBrain.storage.docRegistry;
  const page = docs.idForPath(storedDocumentPath('tracked.md'));
  const inside = docs.idForPath(storedDocumentPath('notes/inside.md'));
  expect(page).toBeDefined();
  expect(inside).toBeDefined();

  await rename(join(folder, 'tracked.md'), join(folder, 'tra\\cked.md'));
  await rename(join(folder, 'notes'), join(folder, 'no\\tes'));
  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([
    { relPath: 'no\\tes', hazard: 'backslash', kind: 'folder' },
    { relPath: 'tra\\cked.md', hazard: 'backslash', kind: 'document' },
  ]);
  expect(docs.idForPath(storedDocumentPath('tracked.md'))).toBe(page);
  expect(docs.idForPath(storedDocumentPath('notes/inside.md'))).toBe(inside);
  await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'names the brain does not accept on this computer, held until renamed: no\\tes (backslash), tra\\cked.md (backslash)',
  );

  await rename(join(folder, 'tra\\cked.md'), join(folder, 'renamed.md'));
  await rename(join(folder, 'no\\tes'), join(folder, 'notes'));
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(docs.idForPath(storedDocumentPath('renamed.md'))).toBe(page);
  expect(docs.idForPath(storedDocumentPath('notes/inside.md'))).toBe(inside);
  expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('a held file that is not a page leaves the folder settled, so Cloud export still runs', async () => {
  const { root, folder } = await sandbox(['a\\b.png', 'page.md']);
  const host = await boot(root, folder);

  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([{ relPath: 'a\\b.png', hazard: 'backslash', kind: 'file' }]);
  expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
});

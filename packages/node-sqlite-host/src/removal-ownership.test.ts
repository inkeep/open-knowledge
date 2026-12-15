import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

type Collaboration = LocalFolderHost['runtime']['hocuspocus'];
type Extension = Collaboration['configuration']['extensions'][number];

const cleanups: Array<() => Promise<unknown> | unknown> = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  const failures: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'a removal-ownership rig failed');
});

async function startHost(files: Readonly<Record<string, string>>): Promise<LocalFolderHost> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-removal-ownership-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    port: 0,
  });
  cleanups.push(() => host.close());
  return host;
}

function holdFirstUnload(host: LocalFolderHost, docName: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let held = false;
  const extension: Extension = {
    async beforeUnloadDocument({ documentName }) {
      if (documentName !== docName || held) return;
      held = true;
      reached.resolve();
      await release.promise;
    },
  };
  const extensions = host.runtime.hocuspocus.configuration.extensions;
  extensions.push(extension);
  cleanups.push(() => {
    const index = extensions.indexOf(extension);
    if (index !== -1) extensions.splice(index, 1);
  });
  releases.push(() => release.resolve());
  return { reached: reached.promise, release: () => release.resolve() };
}

function nameSettles(
  host: LocalFolderHost,
  name: string,
  settled: (id: string | undefined) => boolean,
): Promise<string | undefined> {
  const registry = host.localBrain.storage.docRegistry;
  const witnessed = Promise.withResolvers<string | undefined>();
  const check = () => {
    const id = registry.idForName(name);
    if (settled(id)) witnessed.resolve(id);
  };
  const unsubscribe = registry.onChange(check);
  cleanups.push(unsubscribe);
  check();
  return witnessed.promise.finally(unsubscribe);
}

function ownedPost(host: LocalFolderHost, route: string, body: unknown) {
  const answered = fetch(`${host.url}/api/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.text() }));
  cleanups.push(() => answered.catch(() => undefined));
  return answered;
}

async function loadDirectly(host: LocalFolderHost, docName: string) {
  const connection = await host.runtime.hocuspocus.openDirectConnection(docName);
  cleanups.push(() => connection.disconnect());
  const document = host.runtime.hocuspocus.documents.get(docName);
  expect(document).toBeDefined();
  return document;
}

test('an API delete committed before a replacement took the name closes only the deleted page', async () => {
  const host = await opened(
    await startHost({ 'folder/a.md': '# A\n', 'folder/b.md': '# Removed B\n' }),
  );
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const removedB = registry.idForName('folder/b');
  expect(removedB).toBeDefined();
  await loadDirectly(host, 'folder/a');
  expect(hocuspocus.documents.has('folder/b')).toBe(false);
  const unload = holdFirstUnload(host, 'folder/a');
  const replacementCommitted = nameSettles(
    host,
    'folder/b',
    (id) => id !== undefined && id !== removedB,
  );

  const deleting = ownedPost(host, 'delete-path', { kind: 'folder', path: 'folder' });
  await unload.reached;
  expect(registry.idForName('folder/b')).toBeUndefined();
  const creating = ownedPost(host, 'create-page', { path: 'folder/b.md' });
  const replacement = await replacementCommitted;
  const installed = await loadDirectly(host, 'folder/b');
  unload.release();

  expect(await deleting).toMatchObject({ status: 200 });
  expect((await creating).status).toBeLessThan(300);
  expect(hocuspocus.documents.get('folder/b')).toBe(installed);
  expect(installed?.getMap('lifecycle').get('status')).toBeUndefined();
  expect(registry.idForName('folder/b')).toBe(replacement);
});

test('an API rename committed before a replacement took the name closes only the renamed page', async () => {
  const host = await opened(
    await startHost({ 'folder/a.md': '# A\n', 'folder/b.md': '# Moved B\n' }),
  );
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const movedB = registry.idForName('folder/b');
  expect(movedB).toBeDefined();
  await loadDirectly(host, 'folder/a');
  expect(hocuspocus.documents.has('folder/b')).toBe(false);
  const unload = holdFirstUnload(host, 'folder/a');
  const replacementCommitted = nameSettles(
    host,
    'folder/b',
    (id) => id !== undefined && id !== movedB,
  );

  const renaming = ownedPost(host, 'rename-path', {
    kind: 'folder',
    fromPath: 'folder',
    toPath: 'moved',
  });
  await unload.reached;
  expect(registry.idForName('folder/b')).toBeUndefined();
  expect(registry.idForName('moved/b')).toBe(movedB);
  const creating = ownedPost(host, 'create-page', { path: 'folder/b.md' });
  const replacement = await replacementCommitted;
  const installed = await loadDirectly(host, 'folder/b');
  unload.release();

  expect(await renaming).toMatchObject({ status: 200 });
  expect((await creating).status).toBeLessThan(300);
  expect(hocuspocus.documents.get('folder/b')).toBe(installed);
  expect(installed?.getMap('lifecycle').get('status')).toBeUndefined();
  expect(registry.idForName('folder/b')).toBe(replacement);
});

test('a held folder delete touches neither a page recreated and deleted during its hold nor the page recreated after that', async () => {
  const host = await opened(
    await startHost({ 'folder/a.md': '# A\n', 'folder/b.md': '# First B\n' }),
  );
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const first = registry.idForName('folder/b');
  expect(first).toBeDefined();
  await loadDirectly(host, 'folder/a');
  const unload = holdFirstUnload(host, 'folder/a');

  const deleting = ownedPost(host, 'delete-path', { kind: 'folder', path: 'folder' });
  await unload.reached;
  expect(registry.idForName('folder/b')).toBeUndefined();

  const secondCommitted = nameSettles(host, 'folder/b', (id) => id !== undefined && id !== first);
  const creatingSecond = ownedPost(host, 'create-page', { path: 'folder/b.md' });
  const second = await secondCommitted;
  const secondRemoved = nameSettles(host, 'folder/b', (id) => id === undefined);
  const deletingSecond = ownedPost(host, 'delete-path', { kind: 'file', path: 'folder/b' });
  await secondRemoved;

  const thirdCommitted = nameSettles(
    host,
    'folder/b',
    (id) => id !== undefined && id !== first && id !== second,
  );
  const creatingThird = ownedPost(host, 'create-page', { path: 'folder/b.md' });
  const third = await thirdCommitted;
  const installed = await loadDirectly(host, 'folder/b');
  unload.release();

  expect(await deleting).toMatchObject({ status: 200 });
  expect((await creatingSecond).status).toBeLessThan(300);
  expect(await deletingSecond).toMatchObject({ status: 200 });
  expect((await creatingThird).status).toBeLessThan(300);
  expect(hocuspocus.documents.get('folder/b')).toBe(installed);
  expect(installed?.getMap('lifecycle').get('status')).toBeUndefined();
  expect(registry.idForName('folder/b')).toBe(third);
});

test('an exec commit settled before a re-pointed name was first loaded closes only the pages it moved', async () => {
  const host = await startHost({
    'x.md': '# X\n',
    'a/page.md': 'A\n',
    'b/page.md': 'B\n',
  });
  const { hocuspocus } = host.runtime;
  const registry = host.localBrain.storage.docRegistry;
  const fromA = registry.idForName('a/page');
  const fromB = registry.idForName('b/page');
  expect(fromA).toBeDefined();
  expect(fromB).toBeDefined();
  expect(fromA).not.toBe(fromB);
  await loadDirectly(host, 'x');
  expect(hocuspocus.documents.has('a/page')).toBe(false);
  expect(hocuspocus.documents.has('b/page')).toBe(false);
  const unload = holdFirstUnload(host, 'x');
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  cleanups.push(() => client.close());

  const executing = client.callTool({
    name: 'exec',
    arguments: { command: 'rm x.md && mv a t && mv b a && mv t b' },
  });
  cleanups.push(() => executing.catch(() => undefined));
  await Promise.race([
    unload.reached,
    executing.then((result) => {
      throw new Error(
        `exec settled before its deletion reached the held unload: ${JSON.stringify(result)}`,
      );
    }),
  ]);
  expect(registry.idForName('a/page')).toBe(fromB);
  expect(registry.idForName('b/page')).toBe(fromA);
  const installed = await loadDirectly(host, 'a/page');
  unload.release();

  expect((await executing).isError).not.toBe(true);
  expect(hocuspocus.documents.get('a/page')).toBe(installed);
  expect(installed?.getMap('lifecycle').get('status')).toBeUndefined();
  expect(registry.idForName('a/page')).toBe(fromB);
});

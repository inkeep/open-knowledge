import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { asCli } from './connection-type.test-helper.ts';
import { fileIdAt } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { moveItemThroughV1 } from './versioned-file-actions.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const CONFIG = '';
const HOST_STATE = /(^|\/)(\.ok|\.openknowledge\/local)(\/|$)/;

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function diskSnapshot(folder: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  for (const path of (await readdir(folder, { recursive: true })).sort()) {
    if (HOST_STATE.test(path)) continue;
    const full = join(folder, path);
    entries[path] = (await stat(full)).isDirectory()
      ? '<folder>'
      : (await readFile(full)).toString('base64');
  }
  return entries;
}

async function parentOfNestedBrain(extra: Record<string, string> = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-nested-writes-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  const files: Record<string, string | Buffer> = {
    '.openknowledge/config.yml': CONFIG,
    'parent.md': '# Parent\n',
    'images/logo.png': PNG,
    'public/knowledge/.openknowledge/config.yml': CONFIG,
    'public/knowledge/child.md': '# Child\n',
    ...extra,
  };
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), body);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  expect(await host.settleProjection(10_000)).toBe(true);
  const nested = join(folder, 'public', 'knowledge');
  const listing = async () => {
    const response = await fetch(`${host.url}/v1/brains/local/files?recursive=true&limit=5000`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: unknown[] };
    return items.map((item) => JSON.stringify(item)).sort();
  };
  const listedBefore = await listing();
  const diskBefore = await diskSnapshot(folder);
  expect(listedBefore.some((item) => item.includes('"path":"parent.md"'))).toBe(true);
  const unchanged = async () => {
    expect(await host.settleProjection(10_000)).toBe(true);
    expect(await listing()).toEqual(listedBefore);
    expect(await diskSnapshot(folder)).toEqual(diskBefore);
  };
  return { host, root, folder, nested, unchanged };
}

const send = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
  body: JSON.stringify(body),
});

const runExec = async (host: LocalFolderHost, command: string) => {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    return JSON.stringify(await client.callTool({ name: 'exec', arguments: { command } }));
  } finally {
    await client.close();
  }
};

test.each([
  ['/v1/brains/local/documents', { content: '', path: 'public/knowledge/fresh.md' }],
  ['move', { kind: 'file', fromPath: 'parent.md', toPath: 'public/knowledge/parent.md' }],
  ['move', { kind: 'folder', fromPath: 'public', toPath: 'moved' }],
])('the parent host refuses %s %j into its nested brain', async (route, body) => {
  const { host, nested, unchanged } = await parentOfNestedBrain();

  const response =
    'kind' in body
      ? await moveItemThroughV1(host.url, {
          kind: body.kind === 'folder' ? 'folder' : 'file',
          fromPath: body.fromPath,
          toPath: body.toPath,
        })
      : await fetch(`${host.url}${route}`, asCli(send('POST', body)));

  expect(response.status, await response.clone().text()).toBe(403);
  expect(await response.json()).toMatchObject({
    code: 'OUTSIDE_BRAIN',
    message: `This path belongs to the nested brain at ${nested}. Open that brain instead.`,
  });
  await unchanged();
});

const assetRoute = async (host: LocalFolderHost, route: string) => {
  const asset = /\{([^}]+)\}/.exec(route);
  if (asset === null) return route;
  const id = await fileIdAt(host, 'asset', asset[1] ?? '');
  return route.replace(asset[0], encodeURIComponent(id));
};

test.each([
  ['POST', 'assets/{images/logo.png}/move', { path: 'public/knowledge/logo.png' }],
  ['POST', 'documents', { path: 'public/knowledge/fresh.md', content: '# Fresh\n' }],
  ['POST', 'folders', { path: 'public/knowledge/sub' }],
])('the parent host refuses v1 %s %s %j into its nested brain', async (method, route, body) => {
  const { host, nested, unchanged } = await parentOfNestedBrain();

  const response = await fetch(
    `${host.url}/v1/brains/local/${await assetRoute(host, route)}`,
    asCli(send(method, body)),
  );

  expect(response.status, await response.clone().text()).toBe(403);
  expect(await response.json()).toMatchObject({
    code: 'OUTSIDE_BRAIN',
    message: `This path belongs to the nested brain at ${nested}. Open that brain instead.`,
  });
  await unchanged();
});

const INSIDE = 'belongs to the nested brain at /brain/public/knowledge, a separate brain';
const ROOT = 'Refused: /brain/public/knowledge is a nested brain, a separate brain';

test.each([
  [
    "mkdir -p public/knowledge && printf '# Stray\\n' > public/knowledge/stray.md",
    `Refused: /brain/public/knowledge/stray.md ${INSIDE}`,
  ],
  [
    "printf 'raw' > public/knowledge/data.xyz",
    `Refused: /brain/public/knowledge/data.xyz ${INSIDE}`,
  ],
  ['mkdir -p public/knowledge/sub', ROOT],
  ['mkdir -p public/knowledge && mv parent.md public/knowledge/parent.md', ROOT],
  ['mkdir -p public/knowledge && mv images/logo.png public/knowledge/logo.png', ROOT],
])('exec refuses `%s`, which writes into the nested brain', async (command, refusal) => {
  const { host, nested, unchanged } = await parentOfNestedBrain();

  const text = await runExec(host, command);

  expect(text).toContain(refusal);
  expect(text).not.toContain(nested);
  await unchanged();
});

test.each(['mv public moved', 'rm -r public'])(
  'exec refuses `%s`, which moves or deletes a folder holding the nested brain',
  async (command) => {
    const { host, nested, unchanged } = await parentOfNestedBrain();

    const text = await runExec(host, command);

    expect(text).toContain(
      'Refused: /brain/public contains the nested brain at /brain/public/knowledge, a separate brain inside this one',
    );
    expect(text).not.toContain(nested);
    await unchanged();
  },
);

test('the parent host refuses writes into a folder that became a brain after it started', async () => {
  const { host, folder } = await parentOfNestedBrain({ 'outer/page.md': '# Outer\n' });
  const later = join(folder, 'later');
  const inner = join(folder, 'outer', 'inner');
  for (const brain of [later, inner]) {
    await mkdir(join(brain, '.openknowledge'), { recursive: true });
    await writeFile(join(brain, '.openknowledge', 'config.yml'), CONFIG);
  }

  const created = await fetch(
    `${host.url}/v1/brains/local/documents`,
    asCli(send('POST', { path: 'later/fresh.md', content: '' })),
  );
  expect(created.status, await created.clone().text()).toBe(403);
  expect(await created.json()).toMatchObject({
    message: `This path belongs to the nested brain at ${later}. Open that brain instead.`,
  });
  const renamed = await moveItemThroughV1(host.url, {
    kind: 'folder',
    fromPath: 'outer',
    toPath: 'moved',
  });
  expect(renamed.status, await renamed.clone().text()).toBe(403);
  expect(await renamed.json()).toMatchObject({
    message: `This path belongs to the nested brain at ${inner}. Open that brain instead.`,
  });

  expect(await host.settleProjection(10_000)).toBe(true);
  expect((await readdir(later)).sort()).toEqual(['.openknowledge']);
  expect((await readdir(join(folder, 'outer'))).sort()).toEqual(['inner', 'page.md']);
  expect(await readdir(folder)).not.toContain('moved');
});

test('a write through a folder link that leads out of the brain is refused as a link, not as another brain', async () => {
  const { host, root, folder } = await parentOfNestedBrain();
  await mkdir(join(root, 'outside'));
  await symlink(join(root, 'outside'), join(folder, 'linked'));
  await host.localBrain.files.reconcile();

  const created = await fetch(
    `${host.url}/v1/brains/local/documents`,
    asCli(send('POST', { path: 'linked/x.md', content: '' })),
  );
  expect(created.status, await created.clone().text()).toBe(400);
  expect(await created.text()).toContain("'linked' is a link");
  const text = await runExec(host, "printf '# X\\n' > linked/x.md");
  expect(text).toContain('Refused: /brain/linked is a link');

  expect(await readdir(join(root, 'outside'))).toEqual([]);
});

test('moving files out of a folder that became a link out of the brain before the host saw it is refused on every surface, not answered as a server error', async () => {
  const { host, root, folder } = await parentOfNestedBrain({
    'docs/page.md': '# Page\n',
    'docs/data.csv': 'a,b\n',
  });
  const dataId = await fileIdAt(host, 'document', 'docs/data.csv');
  await host.localBrain.files.close();
  const outside = join(root, 'outside');
  await rename(join(folder, 'docs'), outside);
  await symlink(outside, join(folder, 'docs'));

  const renamed = await moveItemThroughV1(host.url, {
    kind: 'file',
    fromPath: 'docs/page.md',
    toPath: 'page.md',
  });
  expect(renamed.status, await renamed.clone().text()).toBe(400);
  expect(await renamed.json()).toMatchObject({
    code: 'PATH_ESCAPE',
    message: 'Path resolves outside the content directory or contains a symlink cycle.',
  });
  const moved = await fetch(
    `${host.url}/v1/brains/local/documents/${encodeURIComponent(dataId)}/move`,
    asCli(send('POST', { path: 'data.csv' })),
  );
  expect(moved.status, await moved.clone().text()).toBe(400);
  expect(await moved.json()).toMatchObject({ code: 'PATH_ESCAPE' });
  const text = await runExec(host, 'mv docs/page.md page.md');
  expect(text).toContain('Refused: /brain/docs/page.md is outside the brain');

  expect((await readdir(outside)).sort()).toEqual(['data.csv', 'page.md']);
  expect(await readdir(folder)).not.toContain('page.md');
  expect(await readdir(folder)).not.toContain('data.csv');
});

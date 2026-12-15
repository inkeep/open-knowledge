import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { AcpRegistry, getLogger } from '@inkeep/openknowledge-server';
import { createMachineSkillCatalog } from '@inkeep/openknowledge-server/machine-skill-catalog';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { composeNodeBrain } from './boot.ts';
import { fetchBrainListing, listedNameOf } from './files-listing.test-helper.ts';
import { holdFirstOpenCheck, nextAdmission } from './first-open-window.test-helper.ts';
import { call, fileActions } from './folder-host-rig.test-helper.ts';
import { attachNodeBrain } from './listener.ts';
import {
  createHostLocalApi,
  folderBrainOpens,
  type LocalFolderHost,
  startLocalFolderBrain,
  startLocalFolderHost,
} from './local-folder.ts';
import { isShutdownTimeout } from './shutdown.ts';
import { localTokenResolver } from './token-resolver.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const download = (path: string) =>
  `/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`;

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function prepareFolder(config = '') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-assets-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), config);
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  await mkdir(join(folder, 'images'));
  await writeFile(join(folder, 'images', 'logo.png'), PNG);
  await writeFile(join(folder, 'notes.txt'), 'plain text\n');
  return {
    root,
    folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
  };
}

async function bootFolder(config = '', shell?: Readonly<Record<string, string>>) {
  const { root, folder, stateRoot, authorityRegistryPath } = await prepareFolder(config);
  const reactShellDistDir = shell === undefined ? undefined : join(root, 'dist');
  for (const [path, body] of Object.entries(shell ?? {})) {
    const target = join(root, 'dist', path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, body);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot,
    authorityRegistryPath,
    skillsHome: join(root, 'home'),
    ...(reactShellDistDir === undefined ? {} : { reactShellDistDir }),
  });
  hosts.push(host);
  return { root, folder, host };
}

function rawGet(
  url: string,
  target: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      { hostname, port, path: target, agent: false, headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}

async function folderFiles(host: LocalFolderHost, path: string): Promise<unknown> {
  const response = await fetch(
    `${host.url}/v1/brains/local/files?includeTotalCount=true&folderPath=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return response.json();
}

test('serves asset bytes through the path download route and by content path', async () => {
  const { root, host } = await bootFolder();
  await writeFile(join(root, 'outside.png'), PNG);

  const byRoute = await fetch(`${host.url}${download('images/logo.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(byRoute.status).toBe(200);
  expect(byRoute.headers.get('content-type')).toBe('image/png');
  expect(byRoute.headers.get('x-content-type-options')).toBe('nosniff');
  expect(Buffer.from(await byRoute.arrayBuffer())).toEqual(PNG);

  const byPath = await fetch(`${host.url}/images/logo.png`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(byPath.status).toBe(200);
  expect(Buffer.from(await byPath.arrayBuffer())).toEqual(PNG);

  expect(
    (
      await fetch(`${host.url}${download('images/missing.png')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(404);
  const outside = await fetch(`${host.url}${download('../outside.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(outside.status).toBe(403);
  expect(await outside.json()).toMatchObject({ type: 'urn:openknowledge:error:path-escape' });
  expect(
    (
      await fetch(`${host.url}/images/missing.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(404);
});

test('the path download route refuses a non-canonical path to a file it serves', async () => {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, 'scope'));
  await writeFile(join(folder, 'scope', 'notes.txt'), 'scoped text\n');
  const assetAt = (path: string) =>
    fetch(`${host.url}${download(path)}`, { headers: { 'openknowledge-connection-type': 'cli' } });

  const canonical = await assetAt('scope/notes.txt');
  expect(canonical.status).toBe(200);
  expect(await canonical.text()).toBe('scoped text\n');

  const nonCanonical = await assetAt('scope/../scope/notes.txt');
  expect(nonCanonical.status).toBe(404);
  const body = await nonCanonical.text();
  expect(body).not.toContain('scoped text');
  expect(JSON.parse(body)).toMatchObject({ type: 'urn:openknowledge:error:asset-not-found' });
});

test('the listing leaves out a folder the brain ignores and its own state folder', async () => {
  const { root, folder, stateRoot, authorityRegistryPath } = await prepareFolder();
  await writeFile(join(folder, 'analysis.py'), 'print("hi")\n');
  await writeFile(join(folder, '.gitignore'), 'drafts/\n');
  await mkdir(join(folder, 'drafts'));
  await writeFile(join(folder, 'drafts', 'wip.md'), '# WIP\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot,
    authorityRegistryPath,
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.opening;

  const tree = await listed(host);
  expect(tree).toContain('document:welcome');
  expect(tree).toContain('document:analysis.py');
  expect(tree).not.toContain('document:drafts/wip');
  expect(tree).not.toContain('folder:drafts');
  expect(tree.some((entry) => entry.includes('.openknowledge'))).toBe(false);
});

async function listed(host: LocalFolderHost): Promise<string[]> {
  const { items } = await fetchBrainListing(host.url, { recursive: true });
  return items.map((item) => `${item.kind}:${listedNameOf(item)}`);
}

async function contentStatus(host: LocalFolderHost, docName: string): Promise<number> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  await response.body?.cancel();
  return response.status;
}

test('while a first open checks its import, the listing holds what the import read, and files added since join it when the check ends', async () => {
  const check = holdFirstOpenCheck();
  const { folder, host } = await bootFolder();
  await check.checking;
  await writeFile(join(folder, 'later.md'), '# Later\n');

  const tree = await listed(host);
  expect(tree).toEqual(expect.arrayContaining(['document:welcome', 'document:notes.txt']));
  expect(tree).not.toContain('asset:images/logo.png');
  expect(tree).not.toContain('document:later');
  const image = await fetch(`${host.url}${download('images/logo.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(Buffer.from(await image.arrayBuffer())).toEqual(PNG);
  expect(await contentStatus(host, 'welcome')).toBe(200);

  check.release();
  await host.opening;
  expect(await listed(host)).toEqual(
    expect.arrayContaining(['asset:images/logo.png', 'document:later']),
  );
  expect(await contentStatus(host, 'later')).toBe(200);
});

test('answers a non-canonical content target with 404 and keeps serving', async () => {
  const { host } = await bootFolder();

  for (const target of ['//a.png', '/./']) {
    const response = await rawGet(host.url, target);
    expect(response.status, target).toBe(404);
  }
  expect(
    (
      await fetch(`${host.url}/images/logo.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('serves bundled shell files ahead of content and falls back to content under bundle prefixes', async () => {
  const { folder, host } = await bootFolder(undefined, {
    'index.html': '<!doctype html><title>shell</title>',
    'favicon.svg': '<svg>bundled icon</svg>',
    'assets/font.woff2': 'bundled font',
    'excalidraw-assets/fonts/hand.woff2': 'bundled hand font',
  });
  await mkdir(join(folder, 'assets'));
  await writeFile(join(folder, 'assets', 'only.png'), PNG);
  await writeFile(join(folder, 'favicon.svg'), '<svg>content icon</svg>');
  await writeFile(join(folder, 'image (1).png'), PNG);
  await writeFile(join(folder, 'photo.png'), PNG);

  for (const [path, body] of [
    ['/assets/font.woff2', 'bundled font'],
    ['/excalidraw-assets/fonts/hand.woff2', 'bundled hand font'],
    ['/favicon.svg', '<svg>bundled icon</svg>'],
    ['/image%20(1).png', PNG],
    ['/photo.png', PNG],
    ['/settings/editor', '<!doctype html><title>shell</title>'],
  ] as const) {
    const response = await fetch(`${host.url}${path}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status, path).toBe(200);
    if (typeof body === 'string') expect(await response.text(), path).toBe(body);
    else expect(Buffer.from(await response.arrayBuffer()), path).toEqual(body);
  }
  await writeFile(join(folder, 'assets', 'photo@2x.png'), PNG);
  for (const path of ['/assets/only.png', '/assets/photo@2x.png', '/images/logo.png']) {
    const response = await fetch(`${host.url}${path}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status, path).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()), path).toEqual(PNG);
  }
  const entry = await fetch(`${host.url}/`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(entry.status).toBe(200);
  expect(entry.headers.get('content-type')).toContain('text/html');
});

test('an empty reactShellDistDir mounts no shell', async () => {
  const { root, folder, stateRoot, authorityRegistryPath } = await prepareFolder();
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot,
    authorityRegistryPath,
    skillsHome: join(root, 'home'),
    reactShellDistDir: '',
  });
  hosts.push(host);
  expect(
    (await fetch(`${host.url}/`, { headers: { 'openknowledge-connection-type': 'cli' } })).status,
  ).toBe(404);
  expect(
    (
      await fetch(`${host.url}/package.json`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(404);
});

test('refuses a nested brain file on every asset read surface', async () => {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, 'nested', '.openknowledge'), { recursive: true });
  await writeFile(join(folder, 'nested', '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'nested', 'n.txt'), 'nested text\n');
  await writeFile(join(folder, 'nested', 'n.png'), PNG);

  const text = await fetch(`${host.url}${download('notes.txt')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(text.status).toBe(200);
  expect(await text.text()).toBe('plain text\n');
  for (const path of ['nested/n.txt', 'nested/n.png']) {
    const asset = await fetch(`${host.url}${download(path)}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(asset.status, path).toBe(403);
    expect(await asset.json(), path).toMatchObject({
      type: 'urn:openknowledge:error:path-escape',
    });
  }
  expect(
    (
      await fetch(`${host.url}/images/logo.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(`${host.url}/nested/n.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).not.toBe(200);
});

test('withholds the brain state directory from both serving surfaces', async () => {
  const { folder, host } = await bootFolder();
  await writeFile(join(folder, '.openknowledge', 'secret.png'), PNG);

  expect(
    (
      await fetch(`${host.url}${download('images/logo.png')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(`${host.url}/images/logo.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await fetch(`${host.url}${download('.openknowledge/secret.png')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await fetch(`${host.url}/.openknowledge/secret.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(404);
});

test('the path download route answers 404 with none of the bytes for secret, VCS, dependency and ignored files, and serves ordinary text and page files', async () => {
  const withheld = {
    'keys/id_rsa.txt': 'synthetic-withheld-secret-txt\n',
    '.env': 'SYNTHETIC=synthetic-withheld-secret-env\n',
    'sub/.git/notes.json': '{"marker":"synthetic-withheld-git-json"}\n',
    'sub/.git/config': '[core]\n\tmarker = synthetic-withheld-git-config\n',
    'node_modules/pkg/package.json': '{"name":"synthetic-withheld-dependency-json"}\n',
    'node_modules/pkg/index.js': 'export const marker = "synthetic-withheld-dependency-js";\n',
    'drafts/notes.txt': 'synthetic-withheld-ignored-text\n',
  } as const;
  const served = {
    'plain.txt': 'ordinary text file\n',
    'page.md': '# Ordinary page\n\nBody.\n',
  } as const;
  const { host } = await bootFolderWith({ ...withheld, ...served, '.gitignore': 'drafts/\n' });

  for (const [path, body] of Object.entries(served)) {
    const response = await fetch(`${host.url}${download(path)}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status, path).toBe(200);
    expect(await response.text(), path).toBe(body);
  }
  for (const [path, body] of Object.entries(withheld)) {
    const response = await fetch(`${host.url}${download(path)}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status, path).toBe(404);
    const answer = await response.text();
    expect(answer, path).not.toContain(body.trim());
    expect(answer, path).not.toContain('synthetic-withheld');
  }
});

test('the path download route refuses each withheld spelling written on disk, whatever the extension, and still serves a Keynote deck', async () => {
  const marker = 'synthetic-withheld-spelling';
  const zipHead = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const keynote = Buffer.concat([zipHead, Buffer.from('keynote')]);
  const zipped = Buffer.concat([zipHead, Buffer.from(marker)]);
  const withheld: Readonly<Record<string, string | Buffer>> = {
    'node_moduleſ/pkg/notes.txt': `${marker} dependency txt\n`,
    'NODE_MODULEſ/pkg/notes.txt': `${marker} dependency txt\n`,
    'node_moduleſ/pkg/data.json': `{"marker":"${marker}"}\n`,
    '.ſsh/id_rſa': `${marker} ssh key\n`,
    '.ßh/authorized_keys': `${marker} ssh authorized keys\n`,
    '.ẞh/config': `${marker} ssh config\n`,
    '.pgpaẞ': `${marker} pgpass\n`,
    '.pgpaß': `${marker} pgpass\n`,
    'certs/app.keyﬅore': `${marker} keystore\n`,
    'certs/app.keyﬆore': `${marker} keystore\n`,
    'GIT~1/notes.json': `{"marker":"${marker}"}\n`,
    'NODE_M~1/pkg/readme.json': `{"marker":"${marker}"}\n`,
    'SSH~1/config.txt': `${marker} short-name ssh\n`,
    'certs/server.key': `${marker} pem key\n`,
    'decks/trailing-dot.key.': zipped,
    'decks/trailing-space.key ': zipped,
    'decks/stream.key::$DATA': zipped,
  };
  const { host } = await bootFolderWith({ ...withheld, 'decks/plan.key': keynote });

  for (const path of Object.keys(withheld)) {
    const response = await fetch(`${host.url}${download(path)}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    const answer = await response.text();
    expect(response.status, path).toBe(404);
    expect(answer, path).not.toContain(marker);
  }

  const deck = await fetch(`${host.url}${download('decks/plan.key')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(deck.status).toBe(200);
  expect(Buffer.from(await deck.arrayBuffer())).toEqual(keynote);
});

test('refuses a proxied request on both asset surfaces with the loopback-only remediation, a foreign Host on the download route, and still serves a plain loopback one', async () => {
  const { host } = await bootFolder();

  const proxied = await fetch(`${host.url}/images/logo.png`, {
    headers: { 'openknowledge-connection-type': 'cli', 'x-forwarded-for': '203.0.113.7' },
  });
  expect(proxied.status).toBe(403);
  const contentRefusal = (await proxied.json()) as { type: string; title: string };
  expect(contentRefusal).toMatchObject({ type: 'urn:openknowledge:error:host-not-allowed' });
  expect(contentRefusal.title).toContain('serves only this machine');
  const proxiedDownload = await fetch(`${host.url}${download('images/logo.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli', 'x-forwarded-for': '203.0.113.7' },
  });
  expect(proxiedDownload.status).toBe(403);
  expect(proxiedDownload.headers.get('connection')).toBe('close');
  expect(await proxiedDownload.json()).toMatchObject({
    code: 'HOST_NOT_ALLOWED',
    message: contentRefusal.title,
  });
  const foreignHost = await rawGet(host.url, download('images/logo.png'), {
    host: 'evil.example',
  });
  expect(foreignHost.status).toBe(403);
  expect(JSON.parse(foreignHost.body)).toMatchObject({
    code: 'HOST_NOT_ALLOWED',
    message: expect.stringContaining('Host header not allowed.'),
  });
  expect(
    (
      await fetch(`${host.url}/images/logo.png`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('uploads into the configured attachment folder and catalogs the file before answering', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');

  const stored = v1UploadAnswer(
    await uploadOverV1(host.url, PNG, {
      name: 'pasted.png',
      parentDocumentPath: 'welcome.md',
      headers: { origin: host.url },
    }),
  );
  expect(stored).toMatchObject({ status: 200, path: 'media/pasted.png', deduped: false });
  expect(await readFile(join(folder, 'media', 'pasted.png'))).toEqual(PNG);
  expect(JSON.stringify(await folderFiles(host, 'media'))).toContain('pasted.png');

  const served = await fetch(`${host.url}${download('media/pasted.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(Buffer.from(await served.arrayBuffer())).toEqual(PNG);

  const again = v1UploadAnswer(
    await uploadOverV1(host.url, PNG, { name: 'pasted.png', parentDocumentPath: 'welcome.md' }),
  );
  expect(again).toMatchObject({ status: 200, path: 'media/pasted.png', deduped: true });
});

test('an editor paste takes a pasted name, and the same file sent without paste naming keeps its own', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');
  const send = (naming?: 'paste') =>
    uploadOverV1(host.url, PNG, {
      target: {
        kind: 'new',
        name: 'image.png',
        parentDocumentPath: 'welcome.md',
        ...(naming === undefined ? {} : { naming }),
      },
      headers: { origin: host.url },
    });

  expect(v1UploadAnswer(await send())).toMatchObject({
    status: 200,
    path: 'media/image.png',
    deduped: false,
  });
  const pasted = v1UploadAnswer(await send('paste'));
  expect(pasted).toMatchObject({
    status: 200,
    path: expect.stringMatching(/^media\/pasted-\d{8}-\d{6}\.png$/),
  });
  expect(await readFile(join(folder, pasted.path ?? ''))).toEqual(PNG);
  expect(await readFile(join(folder, 'media', 'image.png'))).toEqual(PNG);
});

test('refuses an upload from a foreign origin and writes nothing', async () => {
  const { folder, host } = await bootFolder();

  const refused = v1UploadAnswer(
    await uploadOverV1(host.url, PNG, {
      name: 'pasted.png',
      parentDocumentPath: 'welcome.md',
      headers: { origin: 'https://evil.example' },
    }),
  );
  expect(refused.status).toBe(403);
  await expect(readFile(join(folder, 'pasted.png'))).rejects.toThrow();
  await expect(readdir(join(folder, 'welcome.assets'))).rejects.toThrow();
});

async function attachedFolderBrain({ opened = true } = {}) {
  const { root, folder, stateRoot, authorityRegistryPath } = await prepareFolder();
  const brain = await startLocalFolderBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    configHomeDir: join(root, 'home'),
    contentDir: folder,
    stateRoot,
    authorityRegistryPath,
    shutdownTimeoutMs: 1000,
  });
  if (opened) await brain.opening;
  const server = createServer();
  const localApi = createHostLocalApi({
    contentDir: folder,
    projectDir: folder,
    projectId: brain.brainId,
    principal: brain.localPrincipal,
    ...folderBrainOpens(brain),
    acpRegistry: new AcpRegistry({
      localDir: join(root, 'state', 'acp-registry'),
      log: getLogger('test'),
    }),
    runtime: brain.runtime,
    mutations: brain.mutations,
    homeDirOverride: join(root, 'home'),
    machineSkills: createMachineSkillCatalog(join(root, 'home')),
    brainDocumentId: () => undefined,
  });
  const attachment = attachNodeBrain(server, brain, { localApi });
  server.on('request', (incoming, response) => {
    attachment.middleware(incoming, response, () => {
      response.writeHead(404);
      response.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  const url = `http://127.0.0.1:${address.port}`;
  const put = brain.assetStore.put.bind(brain.assetStore);
  const holds = new Map<string, { reached: () => void; released: PromiseWithResolvers<void> }>();
  vi.spyOn(brain.assetStore, 'put').mockImplementation(async (path, source) => {
    const hold = holds.get(path.slice(path.lastIndexOf('/') + 1));
    if (hold !== undefined) {
      hold.reached();
      await hold.released.promise;
    }
    return put(path, source);
  });
  const holdUpload = async (filename: string) => {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    holds.set(filename, { reached: reached.resolve, released });
    const answer = uploadOverV1(url, PNG, {
      name: filename,
      parentDocumentPath: 'welcome.md',
    }).then(v1UploadAnswer);
    await reached.promise;
    return {
      release() {
        released.resolve();
        return answer.then(({ status, path }) => ({ status, path: path ?? '' }));
      },
    };
  };
  return {
    folder,
    project: brain,
    attachment,
    url,
    holdUpload,
    async dispose() {
      for (const hold of holds.values()) hold.released.resolve();
      server.closeAllConnections();
      await attachment.close();
      await localApi.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await brain.close().catch(() => undefined);
      await brain.closed;
    },
  };
}

async function expectShuttingDown(response: Response): Promise<void> {
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    type: 'urn:openknowledge:error:concurrent-operation',
  });
}

test('closing the brain waits for an admitted upload and refuses asset requests meanwhile', async () => {
  const rig = await attachedFolderBrain();
  try {
    const upload = await rig.holdUpload('held.png');
    let closeSettled = false;
    const closing = rig.project.close().then(
      () => {
        closeSettled = true;
        return false;
      },
      (error: unknown) => {
        closeSettled = true;
        return isShutdownTimeout(error);
      },
    );
    await nextTurn();
    expect(closeSettled).toBe(false);
    await expectShuttingDown(
      await fetch(`${rig.url}${download('images/logo.png')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(await closing).toBe(true);
    const stored = await upload.release();
    expect(stored.status).toBe(200);
    expect(await readFile(join(rig.folder, stored.path))).toEqual(PNG);
    await rig.project.closed;
  } finally {
    await rig.dispose();
  }
});

test('closing in the host order refuses asset requests and catalogs admitted uploads before projection closes', async () => {
  const rig = await attachedFolderBrain();
  try {
    const first = await rig.holdUpload('first.png');
    const second = await rig.holdUpload('second.png');
    await rig.attachment.close();
    const closing = rig.project.close().then(
      () => false,
      (error: unknown) => isShutdownTimeout(error),
    );
    expect(await closing).toBe(true);
    await expectShuttingDown(
      await fetch(`${rig.url}${download('images/logo.png')}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(
      v1UploadAnswer(
        await uploadOverV1(rig.url, PNG, { name: 'late.png', parentDocumentPath: 'welcome.md' }),
      ),
    ).toMatchObject({ status: 503 });
    const stored = await first.release();
    expect(stored.status).toBe(200);
    const sha256 = createHash('sha256').update(PNG).digest('hex');
    expect(await rig.project.localBrain.assets.pathsForSha256(sha256)).toContain(stored.path);
    expect((await second.release()).status).toBe(200);
    await rig.project.closed;
  } finally {
    await rig.dispose();
  }
});

test('closing a brain while its first open checks the import refuses a held upload and stores nothing', async () => {
  const check = holdFirstOpenCheck();
  const rig = await attachedFolderBrain({ opened: false });
  try {
    await check.checking;
    const gate = rig.project.brainOpen;
    if (gate === undefined) throw new Error('Expected a first open to hold writes');
    const content = async () =>
      (await readdir(rig.folder, { recursive: true })).filter(
        (entry) => !entry.startsWith('.openknowledge'),
      );
    const before = await content();
    const held = Promise.withResolvers<void>();
    const admit = gate.admit.bind(gate);
    vi.spyOn(gate, 'admit').mockImplementation((write, call) => {
      held.resolve();
      return admit(write, call);
    });
    const upload = uploadOverV1(rig.url, PNG, {
      name: 'held.png',
      parentDocumentPath: 'welcome.md',
    });
    await held.promise;
    expect(gate.phase().phase).toBe('checking');
    const closing = rig.project.close();
    expect(v1UploadAnswer(await upload)).toMatchObject({ status: 503 });
    check.release();
    await closing.catch(() => undefined);
    await rig.project.closed;
    expect(await content()).toEqual(before);
  } finally {
    check.release();
    await rig.dispose();
  }
});

test('refuses to compose local assets beside a principal resolver', async () => {
  await expect(
    composeNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      db: {} as never,
      storage: {} as never,
      brainId: '12345678-1234-4234-8234-123456789012',
      serverInstanceId: 'asset-composition',
      onClosed: () => undefined,
      principalResolver: localTokenResolver('assets-secret', 'local-person'),
      assets: {} as never,
    }),
  ).rejects.toThrow('cannot compose with a principal resolver');
});

async function mcpUpload(host: LocalFolderHost, args: Record<string, unknown>, bytes = PNG) {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({
      name: 'upload',
      arguments: {
        content: bytes.toString('base64'),
        size: bytes.byteLength,
        sha256: await sha256Hex(Uint8Array.from(bytes)),
        ...args,
      },
    });
    return result as {
      isError?: boolean;
      structuredContent?: { asset?: { id: string; path: string } } & Record<string, unknown>;
      content?: { type: string; text: string }[];
    };
  } finally {
    await client.close();
  }
}

test('the MCP upload tool refuses a page whose name would place its upload folder above it', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: "./{{filename}}"\n');

  const dotted = await mcpUpload(host, { name: 'dotted.png', parentDocumentPath: 'notes/...md' });
  expect(dotted.isError, JSON.stringify(dotted)).toBe(true);
  expect(await readdir(folder)).not.toContain('dotted.png');
});

test('the MCP upload tool stores the file, catalogs it and dedupes a repeat', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');

  const first = await mcpUpload(host, { name: 'diagram.png', parentDocumentPath: 'welcome.md' });
  expect(first.isError, JSON.stringify(first)).not.toBe(true);
  expect(first.structuredContent).toMatchObject({
    asset: { id: expect.any(String), path: 'media/diagram.png' },
    deduped: false,
  });
  const read = await fetch(
    `${host.url}/v1/brains/local/assets/${String(first.structuredContent?.asset?.id)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(read.status).toBe(200);
  const stored = await read.json();
  expect(stored).toMatchObject({ kind: 'asset', path: 'media/diagram.png' });
  expect(first.structuredContent?.asset).toEqual(stored);
  expect(first.structuredContent?.storedEtag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
  expect(first.structuredContent?.storedEtag).toBe(stored.etag);
  expect(await readFile(join(folder, 'media', 'diagram.png'))).toEqual(PNG);
  const served = await fetch(`${host.url}${download('media/diagram.png')}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(Buffer.from(await served.arrayBuffer())).toEqual(PNG);

  const again = await mcpUpload(host, { name: 'diagram.png', parentDocumentPath: 'welcome.md' });
  expect(again.structuredContent).toMatchObject({
    asset: stored,
    storedEtag: stored.etag,
    deduped: true,
  });
});

test('an agent upload of a generic clipboard name keeps that name, dedupes the same bytes there and suffixes other bytes', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');
  const otherPng = Buffer.concat([PNG, Buffer.from([0])]);

  const first = await mcpUpload(host, { name: 'image.png', parentDocumentPath: 'welcome.md' });
  expect(first.structuredContent, JSON.stringify(first)).toMatchObject({
    asset: { path: 'media/image.png' },
    deduped: false,
  });
  expect(await readFile(join(folder, 'media', 'image.png'))).toEqual(PNG);

  const again = await mcpUpload(host, { name: 'image.png', parentDocumentPath: 'welcome.md' });
  expect(again.structuredContent, JSON.stringify(again)).toMatchObject({
    asset: { id: first.structuredContent?.asset?.id, path: 'media/image.png' },
    deduped: true,
  });

  const other = await mcpUpload(
    host,
    { name: 'image.png', parentDocumentPath: 'welcome.md' },
    otherPng,
  );
  expect(other.structuredContent, JSON.stringify(other)).toMatchObject({
    asset: { path: 'media/image-1.png' },
    deduped: false,
  });
  expect(await readFile(join(folder, 'media', 'image.png'))).toEqual(PNG);
  expect(await readFile(join(folder, 'media', 'image-1.png'))).toEqual(otherPng);
  expect((await readdir(join(folder, 'media'))).sort()).toEqual(['image-1.png', 'image.png']);
});

test('a stored file the catalog has not indexed yet is reported at its saved path, not to be repeated', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');
  const registry = host.runtime.application.docRegistry as unknown as {
    resolveAssetPath: (path: string) => { assetId: string } | undefined;
  };
  const real = registry.resolveAssetPath.bind(registry);
  registry.resolveAssetPath = () => undefined;
  const pending = await mcpUpload(host, { name: 'report.png', parentDocumentPath: 'welcome.md' });
  registry.resolveAssetPath = real;

  expect(pending.isError, JSON.stringify(pending)).toBe(true);
  const reported = JSON.parse(pending.content?.[0]?.text ?? '{}') as {
    error: { code: string; message: string; retryable: boolean };
  };
  expect(reported.error).toMatchObject({
    code: 'asset-not-ready',
    retryable: false,
    message: expect.stringContaining('was saved at `media/report.png`'),
  });
  expect(reported.error.message).toContain('Do not repeat the upload');
  expect(await readFile(join(folder, 'media', 'report.png'))).toEqual(PNG);
});

function storedAssetReadAt(
  host: LocalFolderHost,
  path: string,
  read: (assetId: string) => Promise<void>,
) {
  const namespace = host.localBrain.storage.namespaceRepository;
  const real = namespace.fileById.bind(namespace);
  let reached = false;
  namespace.fileById = async (kind, id) => {
    if (
      !reached &&
      kind === 'asset' &&
      host.localBrain.storage.docRegistry.resolveAssetPath(path)?.assetId === id
    ) {
      reached = true;
      await read(id);
    }
    return real(kind, id);
  };
  return () => {
    namespace.fileById = real;
    return reached;
  };
}

function uploadError(result: Awaited<ReturnType<typeof mcpUpload>>) {
  return (
    JSON.parse(result.content?.[0]?.text ?? '{}') as {
      error: { code: string; message: string; retryable: boolean };
    }
  ).error;
}

test('a stored file moved to the trash before its answer is read is reported as gone, not as not indexed yet', async () => {
  const { host } = await bootFolder('content:\n  attachmentFolderPath: media\n');
  const trashed: { status?: number } = {};
  const restore = storedAssetReadAt(host, 'media/gone.png', async (assetId) => {
    trashed.status = (await call(host, 'DELETE', `assets/${encodeURIComponent(assetId)}`)).status;
  });
  const gone = await mcpUpload(host, { name: 'gone.png', parentDocumentPath: 'welcome.md' });

  expect(restore()).toBe(true);
  expect(trashed.status).toBe(200);
  expect(gone.isError, JSON.stringify(gone)).toBe(true);
  const error = uploadError(gone);
  expect(error).toMatchObject({
    code: 'asset-not-found',
    retryable: false,
    message: expect.stringContaining('moved to the trash or deleted'),
  });
  expect(error.message).not.toContain('not indexed');
});

test('a stored file whose answer cannot be read back is reported at its saved path, not as a failure to retry', async () => {
  const { folder, host } = await bootFolder('content:\n  attachmentFolderPath: media\n');
  const restore = storedAssetReadAt(host, 'media/locked.png', async () => {
    throw new Error('database is locked');
  });
  const locked = await mcpUpload(host, { name: 'locked.png', parentDocumentPath: 'welcome.md' });

  expect(restore()).toBe(true);
  expect(locked.isError, JSON.stringify(locked)).toBe(true);
  const error = uploadError(locked);
  expect(error).toMatchObject({
    code: 'asset-not-ready',
    retryable: false,
    message: expect.stringContaining('was saved at `media/locked.png`'),
  });
  expect(error.message).toContain('Do not repeat the upload');
  expect(await readFile(join(folder, 'media', 'locked.png'))).toEqual(PNG);
});

test('the MCP upload tool places the file in an explicit folder', async () => {
  const { folder, host } = await bootFolder();

  const result = await mcpUpload(host, { name: 'chart.png', folder: 'figures/2026' });
  expect(result.structuredContent).toMatchObject({
    asset: { path: 'figures/2026/chart.png' },
  });
  expect(await readFile(join(folder, 'figures', '2026', 'chart.png'))).toEqual(PNG);
});

test('a page named by its full path takes binary uploads and document imports into one attachment folder, and a bare page name or a page that does not exist is refused', async () => {
  const { folder, host } = await bootFolderWith({ 'notes/plan.md': '# Plan\n' });

  const bare = await mcpUpload(host, { name: 'bare.png', parentDocumentPath: 'notes/plan' });
  expect(bare.isError, JSON.stringify(bare)).toBe(true);
  expect(JSON.stringify(bare.content)).toContain('parentDocumentPath');
  await expect(readFile(join(folder, 'notes', 'plan.assets', 'bare.png'))).rejects.toMatchObject({
    code: 'ENOENT',
  });

  const missing = await mcpUpload(host, {
    name: 'missing.png',
    parentDocumentPath: 'notes/missing.md',
  });
  expect(missing.isError, JSON.stringify(missing)).toBe(true);
  expect(JSON.stringify(missing)).toContain('No document exists at `notes/missing.md`');
  await expect(readFile(join(folder, 'notes', 'missing.png'))).rejects.toThrow();
  await expect(readFile(join(folder, 'notes', 'missing.assets', 'missing.png'))).rejects.toThrow();

  const missingImport = await mcpUpload(
    host,
    { name: 'missing.md', parentDocumentPath: 'notes/missing.md' },
    Buffer.from('# Missing\n'),
  );
  expect(missingImport.isError, JSON.stringify(missingImport)).toBe(true);
  expect(JSON.stringify(missingImport)).toContain('No document exists at `notes/missing.md`');
  await expect(readFile(join(folder, 'notes', 'missing.md'))).rejects.toThrow();

  const named = await mcpUpload(host, { name: 'named.png', parentDocumentPath: 'notes/plan.md' });
  expect(named.structuredContent, JSON.stringify(named)).toMatchObject({
    asset: { path: 'notes/plan.assets/named.png' },
  });
  expect(await readFile(join(folder, 'notes', 'plan.assets', 'named.png'))).toEqual(PNG);

  const imported = await mcpUpload(
    host,
    { name: 'drop.md', parentDocumentPath: 'notes/plan.md' },
    Buffer.from('# Drop\n'),
  );
  expect(imported.structuredContent, JSON.stringify(imported)).toMatchObject({
    kind: 'document',
    document: { kind: 'document', path: 'notes/plan.assets/drop.md' },
  });
  expect(imported.structuredContent).not.toHaveProperty('path');
  expect(await readFile(join(folder, 'notes', 'plan.assets', 'drop.md'), 'utf8')).toBe('# Drop\n');

  const beside = await mcpUpload(host, {
    name: 'beside.png',
    parentDocumentPath: 'notes/plan.md',
    placement: 'parent_dir',
  });
  expect(beside.structuredContent, JSON.stringify(beside)).toMatchObject({
    asset: { path: 'notes/beside.png' },
  });
  expect(await readFile(join(folder, 'notes', 'beside.png'))).toEqual(PNG);
});

test('the MCP upload tool refuses a non-asset type with folder guidance, not cloud guidance, and takes a CSV as a text document', async () => {
  const { folder, host } = await bootFolder();
  const bytes = Buffer.from('id,value\n1,2\n\u0000\u0001\u0002 raw export\n');

  const result = await mcpUpload(host, { name: 'export.dat' }, bytes);
  expect(result.isError, JSON.stringify(result)).toBe(true);
  const text = JSON.stringify(result);
  expect(text).toContain('unsupported-asset-type');
  expect(text).toContain('This brain on this computer did not accept the file type.');
  expect(text).toContain('To add this file, copy it into the brain folder');
  expect(text).not.toContain('cloud brain');
  await expect(readFile(join(folder, 'export.dat'))).rejects.toThrow();

  const source = Buffer.from('id,value\n1,2\n');
  const csv = await mcpUpload(host, { name: 'data.csv' }, source);
  expect(csv.isError, JSON.stringify(csv)).not.toBe(true);
  const document = csv.structuredContent?.document as { readonly id?: string } | undefined;
  const read = await fetch(`${host.url}/v1/brains/local/documents/${String(document?.id)}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(read.status).toBe(200);
  const {
    title: _title,
    size: _size,
    version: _version,
    updatedAt: _updatedAt,
    ...identity
  } = (await read.json()) as Record<string, unknown>;
  expect(identity).toMatchObject({ kind: 'document', path: 'data.csv', documentType: 'text' });
  expect(csv.structuredContent).toEqual({
    kind: 'document',
    document: {
      ...identity,
      title: expect.any(String),
      size: source.byteLength,
      version: expect.any(String),
      updatedAt: expect.any(String),
    },
    deduped: false,
  });
  expect(await readFile(join(folder, 'data.csv'), 'utf8')).toBe('id,value\n1,2\n');
});

test('an MCP upload of a text file sent while a first open checks its import waits for the check, then lands as a page on disk', async () => {
  const check = holdFirstOpenCheck();
  const { folder, host } = await bootFolder();
  await check.checking;
  const held = nextAdmission(host.runtime.writeAdmission);
  const csv = mcpUpload(host, { name: 'data.csv' }, Buffer.from('id,value\n1,2\n'));
  await held;
  await expect(readFile(join(folder, 'data.csv'))).rejects.toThrow();

  check.release();
  const result = await csv;
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    kind: 'document',
    document: { kind: 'document', path: 'data.csv' },
  });
  await host.opening;
  expect(await host.settleProjection(10_000)).toBe(true);
  expect(await readFile(join(folder, 'data.csv'), 'utf8')).toBe('id,value\n1,2\n');
});

test('an MCP upload of a text file held by a first open whose check fails is refused for good, and nothing is saved', async () => {
  const check = holdFirstOpenCheck();
  const { folder, host } = await bootFolder();
  await check.checking;
  const held = nextAdmission(host.runtime.writeAdmission);
  const csv = mcpUpload(host, { name: 'data.csv' }, Buffer.from('id,value\n1,2\n'));
  await held;

  check.fail('welcome.md');
  const result = await csv;
  expect(result.isError).toBe(true);
  const reported = JSON.parse(result.content?.[0]?.text ?? '{}') as {
    error: { code: string; message: string; retryable: boolean };
  };
  expect(reported.error).toMatchObject({
    code: 'brain-open-failed',
    retryable: false,
    message: expect.stringContaining('Nothing was saved.'),
  });
  await expect(host.opening).rejects.toThrow();
  await expect(readFile(join(folder, 'data.csv'))).rejects.toThrow();
});

test('the MCP upload tool refuses a replacement and the brain state folder, naming the cause', async () => {
  const { folder, host } = await bootFolder();
  const placed = await mcpUpload(host, { name: 'chart.png' });
  const assetId = placed.structuredContent?.asset?.id;

  const replaced = await mcpUpload(host, { replaceAssetId: assetId, ifMatch: 'etag' });
  expect(replaced.isError).toBe(true);
  expect(JSON.stringify(replaced)).toContain('cannot replace a file in place');
  expect(JSON.stringify(replaced)).not.toContain('refused as malformed');

  const reserved = await mcpUpload(host, { name: 'secret.png', folder: '.openknowledge' });
  expect(reserved.isError).toBe(true);
  expect(JSON.stringify(reserved)).toContain('reserved for brain state');
  await expect(readFile(join(folder, '.openknowledge', 'secret.png'))).rejects.toThrow();
});

const SKILL = '---\nname: notes-skill\ndescription: Notes.\n---\n# Notes\n';

function importUploadedSkill(host: LocalFolderHost) {
  return fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({
      source: 'upload:notes-skill',
      skill: 'notes-skill',
      files: [
        { path: 'SKILL.md', text: SKILL },
        { path: 'references/guide.md', text: '# Guide\n' },
      ],
    }),
  });
}

async function skillFilesOnDisk(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true });
  return entries
    .map((entry) => entry.split(sep).join('/'))
    .filter((entry) => entry.includes('notes-skill'))
    .sort();
}

test('an uploaded skill bundle sent to import lands in the folder, and a repeat writes no second copy', async () => {
  const { folder, host } = await bootFolder();

  const response = await importUploadedSkill(host);
  const body = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(201);
  expect(body).toMatchObject({ skill: { name: 'notes-skill' }, outcome: 'created' });
  expect(await host.settleProjection(5_000)).toBe(true);
  const onDisk = await skillFilesOnDisk(folder);
  expect(onDisk).toContain('.agents/skills/notes-skill/references/guide.md');
  expect(await readFile(join(folder, '.agents/skills/notes-skill/SKILL.md'), 'utf8')).toBe(SKILL);

  const repeat = await importUploadedSkill(host);
  expect(await repeat.json()).toMatchObject({ outcome: 'unchanged' });
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(
    (await skillFilesOnDisk(folder)).filter((entry) => entry.endsWith('/SKILL.md')),
  ).toHaveLength(1);
});

test('a file inside a skill folder is created, replaced, moved and deleted through the page routes', async () => {
  const { folder, host } = await bootFolder();
  const send = async (method: string, path: string, body?: Record<string, unknown>) => {
    const response = await fetch(`${host.url}/v1/brains/local${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: JSON.stringify(await response.json()) };
  };
  expect((await importUploadedSkill(host)).status).toBe(201);
  const dir = '.agents/skills/notes-skill';

  const created = await send('POST', '/documents', {
    path: `${dir}/scripts/run.sh`,
    content: 'echo hi\n',
  });
  expect(created.status, created.body).toBe(201);
  const again = await send('POST', '/documents', { path: `${dir}/scripts/run.sh`, content: 'x\n' });
  expect(again.status, again.body).toBe(409);
  const documentId = (JSON.parse(created.body) as { document: { id: string } }).document.id;
  const written = await send('POST', `/documents/${documentId}/content/write`, {
    content: 'echo bye\n',
    mode: 'replace',
  });
  expect(written.status, written.body).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, dir, 'scripts/run.sh'), 'utf8')).toBe('echo bye\n');

  const moved = await send('POST', `/documents/${documentId}/move`, {
    path: `${dir}/scripts/go.sh`,
  });
  expect(moved.status, moved.body).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, dir, 'scripts/go.sh'), 'utf8')).toBe('echo bye\n');
  const deleted = await send('DELETE', `/documents/${documentId}`);
  expect(deleted.status, deleted.body).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect((await skillFilesOnDisk(folder)).filter((entry) => entry.includes('scripts/'))).toEqual(
    [],
  );
});

async function imageStatus(host: LocalFolderHost, path: string): Promise<number> {
  const response = await fetch(`${host.url}${download(path)}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  await response.body?.cancel();
  return response.status;
}

async function pageWithImage() {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, 'pics'));
  await writeFile(join(folder, 'pics', 'page.md'), '# Page\n\n![Photo](photo.png)\n');
  await writeFile(join(folder, 'pics', 'photo.png'), PNG);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await imageStatus(host, 'pics/photo.png')).toBe(200);
  await rm(join(folder, 'pics', 'page.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  return { folder, host };
}

test("an image stays served after its folder's only page is deleted on disk", async () => {
  const { host } = await pageWithImage();
  expect(await imageStatus(host, 'pics/photo.png')).toBe(200);
  expect(await folderFiles(host, 'pics')).toMatchObject({
    totalCount: 1,
    items: [expect.objectContaining({ kind: 'asset', path: 'pics/photo.png' })],
  });
});

test('an image stays served when a page is recreated beside it after its only page was deleted', async () => {
  const { folder, host } = await pageWithImage();
  const created = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'pics/page.md', content: '' }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, 'pics', 'page.md'), 'utf8')).toBe('');
  expect(await imageStatus(host, 'pics/photo.png')).toBe(200);
});

async function bootFolderWith(files: Readonly<Record<string, string | Buffer>>) {
  const { root, folder, stateRoot, authorityRegistryPath } = await prepareFolder();
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), body);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot,
    authorityRegistryPath,
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return { folder, host };
}

async function renameFolder(host: LocalFolderHost, fromPath: string, toPath: string) {
  expect(await host.settleProjection(5_000)).toBe(true);
  const moved = await fileActions(host).move({ kind: 'folder', fromPath, toPath });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);
}

test('renaming a folder that holds only images rewrites the page links to them', async () => {
  const { folder, host } = await bootFolderWith({
    'welcome.md': '# Welcome\n\n![Logo](images/logo.png)\n',
  });

  await renameFolder(host, 'images', 'pictures');

  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe(
    '# Welcome\n\n![Logo](pictures/logo.png)\n',
  );
  expect(await imageStatus(host, 'pictures/logo.png')).toBe(200);
  expect(await imageStatus(host, 'images/logo.png')).toBe(404);
});

test('renaming a folder rewrites outer links to an image in its page-less subfolder and keeps the moved page link', async () => {
  const { folder, host } = await bootFolderWith({
    'root.md': '# Root\n\n![Shot](guide/shots/one.png)\n',
    'guide/page.md': '# Guide\n\n![Shot](shots/one.png)\n',
    'guide/shots/one.png': PNG,
  });

  await renameFolder(host, 'guide', 'manual');

  expect(await readFile(join(folder, 'root.md'), 'utf8')).toBe(
    '# Root\n\n![Shot](manual/shots/one.png)\n',
  );
  expect(await readFile(join(folder, 'manual', 'page.md'), 'utf8')).toBe(
    '# Guide\n\n![Shot](shots/one.png)\n',
  );
  expect(await imageStatus(host, 'manual/shots/one.png')).toBe(200);
});

test.each(['/api/rename-path'])(
  'moving an attachment without naming its kind renames it through %s',
  async (route) => {
    const { folder, host } = await bootFolderWith({
      'welcome.md': '# Welcome\n\n![Logo](images/logo.png)\n',
    });

    const response = await fetch(`${host.url}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ fromPath: 'images/logo.png', toPath: 'images/brand.png' }),
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      renamedAssets: [{ fromPath: 'images/logo.png', toPath: 'images/brand.png' }],
    });
    expect(await host.settleProjection(5_000)).toBe(true);
    expect(await imageStatus(host, 'images/brand.png')).toBe(200);
    expect(await imageStatus(host, 'images/logo.png')).toBe(404);
    expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe(
      '# Welcome\n\n![Logo](images/brand.png)\n',
    );
  },
);

test('renaming an attachment to a page name through the sidebar route is refused and leaves the file in place', async () => {
  const { folder, host } = await bootFolderWith({});

  const response = await fetch(`${host.url}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'asset', fromPath: 'images/logo.png', toPath: 'images/logo.md' }),
  });

  expect(response.status, await response.clone().text()).toBe(400);
  expect(await response.text()).toContain('would give a stored file a document name');
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await imageStatus(host, 'images/logo.png')).toBe(200);
  expect(await readdir(join(folder, 'images'))).toEqual(['logo.png']);
  expect(await readFile(join(folder, 'images', 'logo.png'))).toEqual(PNG);
});

test('renaming a page to a text document name through the sidebar route turns its file into that text file', async () => {
  const { folder, host } = await bootFolderWith({ 'notes/page.md': 'Kept text.\n' });
  expect(await host.settleProjection(5_000)).toBe(true);

  const response = await fetch(`${host.url}/api/rename-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'asset', fromPath: 'notes/page.md', toPath: 'notes/page.txt' }),
  });

  expect(response.status, await response.clone().text()).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readdir(join(folder, 'notes'))).toEqual(['page.txt']);
  expect(await readFile(join(folder, 'notes', 'page.txt'), 'utf8')).toBe('Kept text.\n');
});

test.each(['report.pdf', 'report..v2.pdf'])(
  'the asset move renames files/%s and rewrites the link to it',
  async (name) => {
    const pdf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const { folder, host } = await bootFolderWith({
      'welcome.md': `# Welcome\n\n[Report](files/${name})\n`,
      [`files/${name}`]: pdf,
    });
    expect(await host.settleProjection(5_000)).toBe(true);

    const moved = await fileActions(host).move({
      kind: 'asset',
      fromPath: `files/${name}`,
      toPath: 'files/summary.pdf',
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body).toMatchObject({ asset: { path: 'files/summary.pdf' } });

    expect(await host.settleProjection(5_000)).toBe(true);
    expect(await readFile(join(folder, 'files', 'summary.pdf'))).toEqual(pdf);
    expect(await imageStatus(host, `files/${name}`)).toBe(404);
    expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe(
      '# Welcome\n\n[Report](files/summary.pdf)\n',
    );
  },
);

function stubSkillsSh(files: () => Record<string, string>): void {
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://skills.sh/api/download/acme/tools/tool')
      return Response.json({
        files: Object.entries(files()).map(([path, contents]) => ({ path, contents })),
        hash: 'h',
      });
    return nativeFetch(input, init);
  });
}

const TOOL_SKILL = '---\nname: tool\ndescription: A skill with a script.\n---\n# Tool\n';

async function importTool(host: LocalFolderHost, replace = false): Promise<string> {
  const response = await fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ source: 'acme/tools', skill: 'tool', replace }),
  });
  const body = (await response.json()) as { skill?: { path?: string }; outcome?: string };
  expect(response.status, JSON.stringify(body)).toBe(body.outcome === 'created' ? 201 : 200);
  expect(await host.settleProjection(5_000)).toBe(true);
  return dirname(body.skill?.path ?? '');
}

async function skillFolderEntries(folder: string, skill: string): Promise<string[]> {
  return (await readdir(join(folder, dirname(skill)))).sort();
}

test('a brain import stores a companion script in the skill folder', async () => {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });
  stubSkillsSh(() => ({ 'SKILL.md': TOOL_SKILL, 'scripts/run.sh': 'echo one\n' }));

  const skill = await importTool(host);

  expect({
    script: await readFile(join(folder, skill, 'scripts', 'run.sh'), 'utf8'),
    siblings: await skillFolderEntries(folder, skill),
  }).toEqual({ script: 'echo one\n', siblings: ['tool'] });
});

test('a replacing brain import swaps the companion script and the folder converges', async () => {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });
  let script = 'echo one\n';
  stubSkillsSh(() => ({ 'SKILL.md': TOOL_SKILL, 'scripts/run.sh': script }));
  await importTool(host);
  script = 'echo two\n';

  const skill = await importTool(host, true);

  expect({
    script: await readFile(join(folder, skill, 'scripts', 'run.sh'), 'utf8'),
    siblings: await skillFolderEntries(folder, skill),
  }).toEqual({ script: 'echo two\n', siblings: ['tool'] });
});

test('deleting a brain skill removes its companion script from disk', async () => {
  const { folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });
  stubSkillsSh(() => ({ 'SKILL.md': TOOL_SKILL, 'scripts/run.sh': 'echo one\n' }));
  const skill = await importTool(host);

  const deleted = await fetch(`${host.url}/v1/brains/local/skills/tool`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'DELETE',
  });
  expect(deleted.status, await deleted.text()).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);

  expect(await skillFolderEntries(folder, skill)).toEqual([]);
});

test('a cross-site page with no Origin cannot make the registry routes preview or discover a local skill source', async () => {
  const { root, host } = await bootFolder();
  const source = join(root, 'source', 'tool');
  await mkdir(source, { recursive: true });
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: tool\ndescription: A local skill.\n---\n# Tool\n',
  );
  const query = `source=${encodeURIComponent(source)}`;
  const statuses = async (headers: Record<string, string>) => ({
    preview: (await rawGet(host.url, `/v1/skill-registry/skill?${query}&name=tool`, headers))
      .status,
    discover: (await rawGet(host.url, `/v1/skill-registry/discover?${query}`, headers)).status,
  });

  expect({
    crossSite: await statuses({ 'sec-fetch-site': 'cross-site' }),
    sameSite: await statuses({ 'sec-fetch-site': 'same-site' }),
    sameOrigin: await statuses({ 'sec-fetch-site': 'same-origin' }),
    nonBrowser: await statuses({}),
  }).toEqual({
    crossSite: { preview: 400, discover: 400 },
    sameSite: { preview: 400, discover: 400 },
    sameOrigin: { preview: 400, discover: 400 },
    nonBrowser: { preview: 400, discover: 400 },
  });
});

test('a brain import copies a skill from a local folder into .agents/skills even where only .claude/skills exists', async () => {
  const { root, folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });
  const source = join(root, 'source', 'tool');
  await mkdir(join(source, 'references'), { recursive: true });
  await writeFile(
    join(source, 'SKILL.md'),
    '---\nname: tool\ndescription: A local skill.\nlicense: MIT\n---\n# Tool\n',
  );
  await writeFile(join(source, 'references', 'notes.md'), '# Notes\n');

  const response = await fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ source }),
  });
  const body = await response.text();
  expect(response.status, body).toBe(201);
  expect(await host.settleProjection(5_000)).toBe(true);

  expect({
    path: (JSON.parse(body) as { skill?: { path?: string } }).skill?.path,
    notes: await readFile(
      join(folder, '.agents', 'skills', 'tool', 'references', 'notes.md'),
      'utf8',
    ),
  }).toEqual({ path: '.agents/skills/tool/SKILL.md', notes: '# Notes\n' });
});

async function skillSource(root: string, script: string, image: Uint8Array) {
  const source = join(
    root,
    `source-${createHash('sha256').update(script).digest('hex').slice(0, 8)}`,
  );
  await mkdir(join(source, 'tool', 'scripts'), { recursive: true });
  await writeFile(
    join(source, 'tool', 'SKILL.md'),
    '---\nname: tool\ndescription: A skill with companions.\n---\n# Tool\n',
  );
  await writeFile(join(source, 'tool', 'scripts', 'run.sh'), script);
  await writeFile(join(source, 'tool', 'logo.png'), image);
  return join(source, 'tool');
}

async function importSkill(host: LocalFolderHost, source: string, replace = false) {
  const response = await fetch(`${host.url}/v1/brains/local/skills/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ source, replace }),
  });
  return { status: response.status, body: await response.text() };
}

async function stagingLeftovers(folder: string): Promise<string[]> {
  return (await readdir(join(folder, '.agents', 'skills'))).filter((entry) =>
    entry.startsWith('ok-import-'),
  );
}

test('a brain import from a local folder stores companion scripts and binaries in the skill folder', async () => {
  const { root, folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });

  const imported = await importSkill(host, await skillSource(root, 'echo one\n', PNG));
  expect(imported.status, imported.body).toBe(201);
  expect(await host.settleProjection(5_000)).toBe(true);

  const skill = join(folder, '.agents', 'skills', 'tool');
  expect({
    script: await readFile(join(skill, 'scripts', 'run.sh'), 'utf8'),
    image: await sha256Hex(await readFile(join(skill, 'logo.png'))),
    served: await imageStatus(host, '.agents/skills/tool/logo.png'),
    leftovers: await stagingLeftovers(folder),
  }).toEqual({ script: 'echo one\n', image: await sha256Hex(PNG), served: 200, leftovers: [] });
});

test('a replacing brain import from a local folder swaps the companions and the folder converges', async () => {
  const { root, folder, host } = await bootFolder();
  await mkdir(join(folder, '.claude', 'skills'), { recursive: true });
  const first = await importSkill(host, await skillSource(root, 'echo one\n', PNG));
  expect(first.status, first.body).toBe(201);
  expect(await host.settleProjection(5_000)).toBe(true);
  const image = Buffer.concat([PNG, Buffer.from([0])]);

  const replaced = await importSkill(host, await skillSource(root, 'echo two\n', image), true);
  expect(replaced.status, replaced.body).toBe(200);
  expect(await host.settleProjection(5_000)).toBe(true);

  const skill = join(folder, '.agents', 'skills', 'tool');
  expect({
    script: await readFile(join(skill, 'scripts', 'run.sh'), 'utf8'),
    image: await sha256Hex(await readFile(join(skill, 'logo.png'))),
    leftovers: await stagingLeftovers(folder),
  }).toEqual({ script: 'echo two\n', image: await sha256Hex(image), leftovers: [] });
});

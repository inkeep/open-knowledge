import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  openKnowledgeUserHomeDir,
  serveCloudTokens,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { formatUploadEtag, partsDigest } from '@inkeep/openknowledge-core/uploads';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createAppCloudBrains } from './cloud.ts';
import { downloadFilesRead, saveReadFile } from './files-read.ts';
import { createBrainDispatcher, createBrainRouting } from './routing.ts';

const fsFaults = vi.hoisted(() => ({
  inodeQuota: undefined as { readonly folder: string; readonly entries: number } | undefined,
  closeFailsWhenUnwritten: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const { dirname } = await import('node:path');
  const writes = new Set<PropertyKey>(['write', 'writev', 'writeFile', 'appendFile']);
  const exists = (path: string) =>
    fs.lstat(path).then(
      () => true,
      () => false,
    );
  async function open(...args: Parameters<typeof fs.open>) {
    const [path] = args;
    const quota = fsFaults.inodeQuota;
    if (
      quota !== undefined &&
      typeof path === 'string' &&
      dirname(path) === quota.folder &&
      !(await exists(path)) &&
      (await fs.readdir(quota.folder)).length >= quota.entries
    )
      throw Object.assign(new Error(`EDQUOT: disk quota exceeded, open '${path}'`), {
        code: 'EDQUOT',
        syscall: 'open',
        path,
      });
    const handle = await fs.open(...args);
    if (!fsFaults.closeFailsWhenUnwritten) return handle;
    let written = false;
    return new Proxy(handle, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === 'close')
          return async () => {
            await target.close();
            if (!written)
              throw Object.assign(new Error('EIO: i/o error, close'), {
                code: 'EIO',
                syscall: 'close',
              });
          };
        if (typeof value !== 'function') return value;
        return (...rest: unknown[]) => {
          if (writes.has(key)) written = true;
          return value.apply(target, rest);
        };
      },
    });
  }
  return { ...fs, open, default: { ...fs, open } };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DOWNLOADS = join(tmpdir(), 'openknowledge-');
function removeDownloads(localPath: unknown) {
  if (typeof localPath !== 'string' || !localPath.startsWith(DOWNLOADS)) return;
  const folder = localPath.indexOf(sep, DOWNLOADS.length);
  if (folder !== -1)
    cleanups.push(() => rm(localPath.slice(0, folder), { recursive: true, force: true }));
}

const BRAIN_ID = '6f1c1b0e-0000-4000-8000-000000000001';
const assetAt = (path: string) =>
  `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/download?path=${encodeURIComponent(path)}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

interface Served {
  readonly status: number;
  readonly body?: Uint8Array;
  readonly location?: string;
  readonly etag?: string;
  readonly fail?: 'hang-up' | 'truncate' | 'stall' | 'stall-body';
}

async function fakeCloud(options: {
  readonly filesRead: unknown[];
  readonly serve?: Record<string, Served>;
  readonly projectToken?: 'token' | 'signed-out';
  readonly signIn?: 'app' | 'cli';
}) {
  const home = await mkdtemp(join(tmpdir(), 'ok-files-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const fetched: { url: string; authorization?: string; delivery?: string }[] = [];
  const tools: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      const url = request.url ?? '';
      fetched.push({
        url,
        authorization: request.headers.authorization,
        delivery: request.headers['openknowledge-asset-delivery'] as string | undefined,
      });
      const served = options.serve?.[url] ?? { status: 404 };
      if (served.fail === 'hang-up') {
        request.socket.destroy();
        return;
      }
      if (served.fail === 'stall') return;
      if (served.fail === 'stall-body') {
        response.writeHead(200, { 'content-length': '1000' });
        response.write(PNG);
        return;
      }
      if (served.fail === 'truncate') {
        response.writeHead(200, { 'content-length': '1000' });
        response.write(PNG);
        setTimeout(() => request.socket.destroy(), 20);
        return;
      }
      response.writeHead(served.status, {
        ...(served.location ? { location: served.location } : {}),
        ...(served.etag ? { etag: served.etag } : {}),
      });
      response.end(served.body ?? '');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    tools.push(body.params.name);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [{ type: 'text', text: 'served' }],
          structuredContent:
            body.params.name === 'brains'
              ? { brains: [{ id: BRAIN_ID, qualifiedName: 'acme/notes' }] }
              : {
                  stdout: '',
                  stderr: 'cat: /brain/img/logo.png: No such file or directory\n',
                  exitCode: 1,
                  cwd: '/brain',
                  enrichedPaths: [],
                  wrote: [],
                  unchanged: [],
                  advisories: [],
                  filesRead: options.filesRead,
                },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('TCP listener missing');
  const origin = `http://127.0.0.1:${address.port}`;
  const pointer = {
    resource: `${origin}/mcp`,
    issuer: 'https://issuer.invalid',
    keyringService: 'synthetic-keyring',
  };
  const tokenResources: string[] = [];
  const minted = (resource: string) => ({
    token: resource.endsWith('/mcp') ? 'account-token' : 'project-token',
    expiresAt: Date.now() + 600_000,
  });
  const cliAuth = {
    token: async (resource: string) => {
      tokenResources.push(resource);
      return minted(resource);
    },
  };
  if (options.signIn === 'cli') {
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, 'account.json'), JSON.stringify(pointer));
  } else writeFederatedMcpPointer(home, pointer);
  const socket = await serveCloudTokens(home, async (resource) => {
    tokenResources.push(resource);
    if (options.projectToken === 'signed-out' && tokenResources.length >= 3)
      return { kind: 'signed-out' };
    return { kind: 'token', token: minted(resource) };
  });
  cleanups.push(() => new Promise<void>((resolve) => socket.close(() => resolve())));
  const exec = async (
    command = 'cat img/logo.png',
    gateway?: Parameters<typeof createBrainDispatcher>[0]['gateway'],
  ) => {
    const result = await createBrainDispatcher({
      home,
      startupCwd: home,
      env: {},
      brain: 'acme/notes',
      cliAuth,
      ...(gateway ? { gateway } : {}),
    })({
      tool: 'exec',
      arguments: { command },
      client: { name: 'files-read-test' },
      signal: new AbortController().signal,
    });
    return result.structuredContent as { filesRead?: Record<string, unknown>[] };
  };
  return { origin, fetched, tools, tokenResources, exec };
}

function execResult(filesRead: unknown[]) {
  return {
    content: [{ type: 'text' as const, text: 'served' }],
    structuredContent: { stdout: '', exitCode: 1, wrote: [], filesRead },
  };
}

test('a binary file the command read is saved into a new temp folder with a brain token over the path download route', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      {
        path: '/brain/img/logo.png',
        type: 'image/png',
        size: PNG.byteLength,
        link: 'https://files.invalid/logo.png?sig=1',
      },
    ],
    serve: { [assetAt('img/logo.png')]: { status: 200, body: PNG } },
  });

  const { filesRead } = await cloud.exec();

  const localPath = filesRead?.[0]?.localPath;
  expect(typeof localPath).toBe('string');
  removeDownloads(localPath);
  expect(String(localPath).startsWith(join(tmpdir(), 'openknowledge-'))).toBe(true);
  expect(String(localPath).endsWith(join('img', 'logo.png'))).toBe(true);
  expect(await readFile(String(localPath))).toEqual(PNG);
  expect(filesRead?.[0]).toMatchObject({ path: '/brain/img/logo.png', type: 'image/png' });
  expect(filesRead?.[0]).not.toHaveProperty('link');
  expect(cloud.fetched).toEqual([
    {
      url: assetAt('img/logo.png'),
      authorization: 'Bearer account-token',
      delivery: 'bytes',
    },
  ]);
  expect(cloud.tokenResources).toContain(`${cloud.origin}/mcp`);
});

test('a redirect or an error status from the serve route is reported for that file and saves nothing', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      { path: '/brain/a.png', type: 'image/png', size: 4 },
      { path: '/brain/gone.pdf', type: 'application/pdf', size: 4 },
      { path: '/brain/b #1.png', type: 'image/png', size: PNG.byteLength },
    ],
    serve: {
      [assetAt('a.png')]: { status: 302, location: 'https://content.invalid/a' },
      [assetAt('b #1.png')]: { status: 200, body: PNG },
    },
  });

  const { filesRead } = await cloud.exec('cat a.png gone.pdf "b #1.png"');

  expect(filesRead?.[0]).toEqual({
    path: '/brain/a.png',
    type: 'image/png',
    size: 4,
    downloadError: 'Cloud answered with a redirect instead of the file.',
  });
  expect(filesRead?.[1]).toEqual({
    path: '/brain/gone.pdf',
    type: 'application/pdf',
    size: 4,
    downloadError: 'Cloud answered HTTP 404.',
  });
  const saved = String(filesRead?.[2]?.localPath);
  removeDownloads(saved);
  expect(await readFile(saved)).toEqual(PNG);
  expect(await readdir(join(saved, '..'))).toEqual(['b #1.png']);
  expect(cloud.fetched.map((request) => request.url)).toEqual([
    assetAt('a.png'),
    assetAt('gone.pdf'),
    assetAt('b #1.png'),
  ]);
});

test('a file path that would land outside the temp folder is refused without a request', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      { path: '/brain/../../escape.png', type: 'image/png', size: 4 },
      { path: '/elsewhere/x.png', type: 'image/png', size: 4 },
    ],
  });

  const { filesRead } = await cloud.exec();

  expect(filesRead?.map((entry) => entry.downloadError)).toEqual([
    'The brain named a file outside itself.',
    'The brain named a file outside itself.',
  ]);
  expect(cloud.fetched).toEqual([]);
});

test('without a brain credential every file reports the sign-in remedy and the shell result is kept', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      {
        path: '/brain/img/logo.png',
        type: 'image/png',
        size: 4,
        link: 'https://files.invalid/logo.png?sig=1',
      },
    ],
    projectToken: 'signed-out',
  });

  const result = await cloud.exec();

  expect(result).toMatchObject({
    exitCode: 1,
    stderr: 'cat: /brain/img/logo.png: No such file or directory\n',
    filesRead: [
      {
        path: '/brain/img/logo.png',
        link: 'https://files.invalid/logo.png?sig=1',
        downloadError:
          'Not signed in to OpenKnowledge on this computer. The app, or `openknowledge login` in a terminal, signs this computer in.',
      },
    ],
  });
  expect(cloud.fetched).toEqual([]);
});

test('when no temp folder can be made the files report it and nothing is fetched', async () => {
  const cloud = await fakeCloud({
    filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: 4 }],
  });
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = join(tmpdir(), 'ok-files-missing', 'nested');
  let result: Awaited<ReturnType<typeof cloud.exec>>;
  try {
    result = await cloud.exec();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }

  expect(result.filesRead?.[0]?.downloadError).toBe(
    'No temporary folder could be created on this computer (ENOENT).',
  );
  expect(cloud.fetched).toEqual([]);
});

test('a command that read no binary file makes no brain lookup and no download', async () => {
  const cloud = await fakeCloud({ filesRead: [] });

  const result = await cloud.exec('ls');

  expect(result.filesRead).toEqual([]);
  expect(cloud.tools).toEqual(['exec']);
  expect(cloud.tokenResources).toEqual([`${cloud.origin}/mcp`]);
  expect(cloud.fetched).toEqual([]);
});

test('a dropped connection, a cut-off body and a file that cannot be saved each fail only their own file', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      { path: '/brain/drop.png', type: 'image/png', size: 4 },
      { path: '/brain/cut.png', type: 'image/png', size: 1000 },
      { path: '/brain/x.png', type: 'image/png', size: PNG.byteLength },
      { path: '/brain/x.png/y.png', type: 'image/png', size: PNG.byteLength },
    ],
    serve: {
      [assetAt('drop.png')]: { status: 200, fail: 'hang-up' },
      [assetAt('cut.png')]: { status: 200, fail: 'truncate' },
      [assetAt('x.png')]: { status: 200, body: PNG },
      [assetAt('x.png/y.png')]: { status: 200, body: PNG },
    },
  });

  const { filesRead } = await cloud.exec('cat drop.png cut.png x.png x.png/y.png');

  const saved = String(filesRead?.[2]?.localPath);
  removeDownloads(saved);
  expect(await readFile(saved)).toEqual(PNG);
  expect(filesRead?.map((entry) => entry.downloadError)).toEqual([
    expect.stringMatching(/^Cloud could not be reached \(\S+\)\.$/),
    expect.stringMatching(/^The download was interrupted \(\S+\)\.$/),
    undefined,
    expect.stringMatching(/ \(E[A-Z]+\)\.$/),
  ]);
  expect(filesRead?.[3]?.downloadError).toContain(
    `The file could not be saved under ${join(saved, '..')} (`,
  );
  expect(await readdir(join(saved, '..'))).toEqual(['x.png']);
});

test('with the app closed the CLI sign-in mints the brain credential for the download', async () => {
  const cloud = await fakeCloud({
    filesRead: [{ path: '/brain/img/logo.png', type: 'image/png', size: PNG.byteLength }],
    serve: { [assetAt('img/logo.png')]: { status: 200, body: PNG } },
    signIn: 'cli',
  });

  const { filesRead } = await cloud.exec();

  const localPath = String(filesRead?.[0]?.localPath);
  removeDownloads(localPath);
  expect(await readFile(localPath)).toEqual(PNG);
  expect(cloud.fetched).toMatchObject([{ authorization: 'Bearer account-token' }]);
  expect(cloud.tokenResources).toEqual([
    `${cloud.origin}/mcp`,
    `${cloud.origin}/mcp`,
    `${cloud.origin}/mcp`,
  ]);
});

test('a download that stalls before or during its body times out for that file, and the result still returns', async () => {
  const cloud = await fakeCloud({
    filesRead: [],
    serve: {
      [assetAt('silent.png')]: { status: 200, fail: 'stall' },
      [assetAt('slow.png')]: { status: 200, fail: 'stall-body' },
      [assetAt('ok.png')]: { status: 200, body: PNG },
    },
  });
  const sizes: number[] = [];

  const result = await downloadFilesRead(
    execResult([
      { path: '/brain/silent.png', type: 'image/png', size: 4 },
      { path: '/brain/slow.png', type: 'image/png', size: 1000 },
      { path: '/brain/ok.png', type: 'image/png', size: PNG.byteLength },
    ]),
    {
      linkPolicy: { message: 'No link expected in this version download', retryable: false },
      access: async () => ({
        ok: true,
        brain: { base: `${cloud.origin}/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
        token: 'project-token',
      }),
      fetch,
      signal: new AbortController().signal,
      timeoutMs: (size) => {
        sizes.push(size);
        return 100;
      },
    },
  );

  const filesRead = (result.structuredContent as { filesRead: Record<string, unknown>[] })
    .filesRead;
  const saved = String(filesRead[2]?.localPath);
  removeDownloads(saved);
  expect(filesRead.map((entry) => entry.downloadError)).toEqual([
    'The download timed out.',
    'The download timed out.',
    undefined,
  ]);
  expect(await readFile(saved)).toEqual(PNG);
  expect(sizes).toEqual([4, 1000, PNG.byteLength]);
  expect(result.structuredContent).toMatchObject({ exitCode: 1, wrote: [] });
});

test('a body cut off or stalled mid-stream leaves neither the file nor a partial copy in the temp folder', async () => {
  const cloud = await fakeCloud({
    filesRead: [],
    serve: {
      [assetAt('cut.png')]: { status: 200, fail: 'truncate' },
      [assetAt('slow.png')]: { status: 200, fail: 'stall-body' },
      [assetAt('ok.png')]: { status: 200, body: PNG },
    },
  });

  const result = await downloadFilesRead(
    execResult([
      { path: '/brain/cut.png', type: 'image/png', size: 1000 },
      { path: '/brain/slow.png', type: 'image/png', size: 1000 },
      { path: '/brain/ok.png', type: 'image/png', size: PNG.byteLength },
    ]),
    {
      linkPolicy: { message: 'No link expected in this version download', retryable: false },
      access: async () => ({
        ok: true,
        brain: { base: `${cloud.origin}/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
        token: 'project-token',
      }),
      fetch,
      signal: new AbortController().signal,
      timeoutMs: () => 300,
    },
  );

  const filesRead = (result.structuredContent as { filesRead: Record<string, unknown>[] })
    .filesRead;
  const saved = String(filesRead[2]?.localPath);
  removeDownloads(saved);
  expect(filesRead.map((entry) => entry.downloadError)).toEqual([
    expect.stringMatching(/^The download was interrupted \(\S+\)\.$/),
    'The download timed out.',
    undefined,
  ]);
  expect(await readFile(saved)).toEqual(PNG);
  expect(await readdir(join(saved, '..'))).toEqual(['ok.png']);
});

test('a body that differs from the file its ETag names is refused and leaves no copy; a matching one is saved, whole or in parts', async () => {
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const wholeEtag = formatUploadEtag({ kind: 'sha256', value: sha256(PNG) });
  const partsEtag = formatUploadEtag(
    await partsDigest(
      [0, 4, 8].map((start) => sha256(PNG.subarray(start, start + 4))),
      4,
    ),
  );
  const damaged = Buffer.from(PNG.map((byte, index) => (index === 9 ? byte ^ 0xff : byte)));
  const cloud = await fakeCloud({
    filesRead: [],
    serve: {
      [assetAt('whole.png')]: { status: 200, body: PNG, etag: wholeEtag },
      [assetAt('parts.png')]: { status: 200, body: PNG, etag: partsEtag },
      [assetAt('damaged.png')]: { status: 200, body: damaged, etag: partsEtag },
    },
  });

  const result = await downloadFilesRead(
    execResult(
      ['whole.png', 'parts.png', 'damaged.png'].map((name) => ({
        path: `/brain/${name}`,
        type: 'image/png',
        size: PNG.byteLength,
      })),
    ),
    {
      linkPolicy: { message: 'No link expected in this version download', retryable: false },
      access: async () => ({
        ok: true,
        brain: { base: `${cloud.origin}/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
        token: 'project-token',
      }),
      fetch,
      signal: new AbortController().signal,
    },
  );

  const filesRead = (result.structuredContent as { filesRead: Record<string, unknown>[] })
    .filesRead;
  removeDownloads(filesRead[0]?.localPath);
  const folder = join(String(filesRead[0]?.localPath), '..');
  expect(filesRead.map((entry) => entry.downloadError)).toEqual([
    undefined,
    undefined,
    'The download did not match the file in Cloud.',
  ]);
  expect(await readFile(join(folder, 'whole.png'))).toEqual(PNG);
  expect(await readFile(join(folder, 'parts.png'))).toEqual(PNG);
  expect((await readdir(folder)).sort()).toEqual(['parts.png', 'whole.png']);
});

test('a downloaded file that cannot be moved into place is reported and leaves no partial copy behind', async () => {
  const cloud = await fakeCloud({
    filesRead: [
      { path: '/brain/d.png/z.png', type: 'image/png', size: PNG.byteLength },
      { path: '/brain/d.png', type: 'image/png', size: PNG.byteLength },
    ],
    serve: {
      [assetAt('d.png/z.png')]: { status: 200, body: PNG },
      [assetAt('d.png')]: { status: 200, body: PNG },
    },
  });

  const { filesRead } = await cloud.exec('cat d.png/z.png d.png');

  const saved = String(filesRead?.[0]?.localPath);
  removeDownloads(saved);
  const folder = join(saved, '../..');
  expect(await readFile(saved)).toEqual(PNG);
  expect(filesRead?.[1]?.downloadError).toContain(`The file could not be saved under ${folder} (`);
  expect(filesRead?.[1]?.downloadError).toMatch(/ \(E[A-Z]+\)\.$/);
  expect(await readdir(folder)).toEqual(['d.png']);
  expect(await readdir(join(folder, 'd.png'))).toEqual(['z.png']);
});

async function partialCopy(temp: string, byteLength: number) {
  for (;;) {
    for (const folder of await readdir(temp)) {
      for (const name of await readdir(join(temp, folder))) {
        if ((await stat(join(temp, folder, name))).size === byteLength)
          return { folder: join(temp, folder), name };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('while a body is still arriving its bytes are held under a temporary name, never under the file name', async () => {
  const cloud = await fakeCloud({
    filesRead: [],
    serve: { [assetAt('slow.png')]: { status: 200, fail: 'stall-body' } },
  });
  const temp = await mkdtemp(join(tmpdir(), 'ok-files-tmp-'));
  cleanups.push(() => rm(temp, { recursive: true, force: true }));
  const cancel = new AbortController();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  let result: Awaited<ReturnType<typeof downloadFilesRead>>;
  let held: Awaited<ReturnType<typeof partialCopy>>;
  try {
    const pending = downloadFilesRead(
      execResult([{ path: '/brain/slow.png', type: 'image/png', size: 1000 }]),
      {
        access: async () => ({
          ok: true,
          brain: { base: `${cloud.origin}/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
          token: 'project-token',
        }),
        fetch,
        signal: cancel.signal,
        timeoutMs: () => 60_000,
      },
    );
    held = await partialCopy(temp, PNG.byteLength);
    expect(held.name).not.toBe('slow.png');
    expect(await readdir(held.folder)).not.toContain('slow.png');
    cancel.abort();
    result = await pending;
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }

  expect(
    (result.structuredContent as { filesRead: Record<string, unknown>[] }).filesRead[0]
      ?.downloadError,
  ).toMatch(/^The download was interrupted/);
  expect(await readdir(held.folder)).toEqual([]);
});

test('through the background app, a Cloud exec still saves each file it read', async () => {
  const filesRead = [
    { path: '/brain/img/logo.png', type: 'image/png', size: PNG.byteLength },
    { path: '/brain/../escape.png', type: 'image/png', size: 1 },
  ];
  const cloud = await fakeCloud({
    filesRead,
    serve: { [assetAt('img/logo.png')]: { status: 200, body: PNG } },
  });
  const routed: (string | undefined)[] = [];
  const gateway = {
    url: 'http://127.0.0.1:1',
    token: 't',
    version: undefined,
    host: 'app' as const,
  };
  const { filesRead: saved } = await cloud.exec('cat img/logo.png', async () => ({
    live: async () => gateway,
    start: async () => ({ kind: 'live', gateway }),
    send: async (_gateway, _call, brain) => {
      routed.push(brain);
      return { kind: 'answered', result: execResult(filesRead) };
    },
  }));
  expect(routed).toEqual(['acme/notes']);
  expect(cloud.tools).not.toContain('exec');
  const localPath = String(saved?.[0]?.localPath);
  removeDownloads(localPath);
  expect(await readFile(localPath)).toEqual(PNG);
  expect(saved?.[1]).toMatchObject({ downloadError: expect.stringContaining('outside') });
  expect(cloud.fetched.map(({ url }) => url)).toEqual([assetAt('img/logo.png')]);
});

test('read_asset --out marks a missing file and a redirect as not worth retrying, a refused sign-in and a busy Cloud as retryable', async () => {
  const brainUrl = `https://cloud.example.com/projects/${BRAIN_ID}`;
  const read = {
    content: [],
    structuredContent: { path: 'img/a.png', assetId: 'a1', size: 4 },
  };
  const outcome = async (
    answer: () => Response,
    access: () => Promise<unknown> = async () => ({
      ok: true,
      brain: { base: brainUrl, brainId: BRAIN_ID },
      token: 'project-token',
    }),
  ) =>
    (
      (
        await saveReadFile(read, join(tmpdir(), `ok-never-written-${BRAIN_ID}.png`), {
          linkPolicy: { message: 'No link expected in this brain download', retryable: false },
          access: access as never,
          fetch: (async () => answer()) as typeof fetch,
          signal: new AbortController().signal,
        })
      ).structuredContent as { error: { code: string; message: string; retryable: boolean } }
    ).error;

  expect(await outcome(() => new Response(null, { status: 404 }))).toMatchObject({
    code: 'download-failed',
    retryable: false,
  });
  expect(
    await outcome(() => new Response(null, { status: 302, headers: { location: '/x' } })),
  ).toMatchObject({ retryable: false });
  const refused = await outcome(() => new Response(null, { status: 401 }));
  expect(refused).toMatchObject({ retryable: true });
  expect(refused.message).toContain('sign in');
  expect(await outcome(() => new Response(null, { status: 503 }))).toMatchObject({
    retryable: true,
  });
  expect(
    await outcome(
      () => new Response(null, { status: 200 }),
      async () => ({
        ok: false,
        message: 'Cloud no longer lists this brain for this sign-in.',
        retryable: false,
      }),
    ),
  ).toMatchObject({ retryable: false });
});

test.each([
  [
    'https://files.openknowledgecontent.com/signed',
    200,
    true,
    'https://files.openknowledgecontent.com',
  ],
  ['https://files-stage.example.test/signed', 200, true, 'https://files-stage.example.test'],
  ['https://files-dev.localtest.me:8791/signed', 200, true, 'https://files-dev.localtest.me:8791'],
  ['https://evil.example/signed', 200, false],
  ['http://files.openknowledgecontent.com/signed', 200, false],
  ['https://files.openknowledgecontent.com.evil.example/signed', 200, false],
  ['https://user:password@files.openknowledgecontent.com/signed', 200, false],
  ['not a URL', 200, false],
  ['https://files.openknowledgecontent.com/signed', 403, false],
])(
  'Guest read_asset validates and downloads a Cloud link %s (%s)',
  async (link, status, succeeds, contentOrigin = 'https://files.openknowledgecontent.com') => {
    const home = await mkdtemp(join(tmpdir(), 'ok-media-download-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const file = join(home, 'chart.png');
    const resource = 'https://cloud.example.test/mcp';
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'account.json'),
      JSON.stringify({
        resource,
        issuer: 'https://cloud.example.test',
        keyringService: 'test-keyring',
      }),
    );
    const credentials: string[] = [];
    const downloads: string[] = [];
    const dispatch = createBrainDispatcher({
      home,
      startupCwd: home,
      env: {},
      saveTo: file,
      cliAuth: {
        token: async (audience) => {
          credentials.push(audience);
          return { token: 'account-token', expiresAt: Date.now() + 600_000 };
        },
      },
      fetch: async (url, init) => {
        if (url instanceof Request && url.url === resource) {
          const request = await url.json();
          expect(request.params.name).toBe('read_asset');
          return Response.json({
            jsonrpc: '2.0',
            id: request.id,
            result: {
              content: [],
              structuredContent: { path: 'img/chart.png', size: PNG.length, link },
            },
          });
        }
        if (String(url) === 'https://cloud.example.test/.well-known/openknowledge-content') {
          expect(init?.headers).toBeUndefined();
          expect(init?.redirect).toBe('manual');
          return Response.json({ origin: contentOrigin });
        }
        downloads.push(String(url));
        expect(String(url)).toBe(link);
        expect(init?.headers).toBeUndefined();
        expect(init?.redirect).toBe('manual');
        return new Response(status === 200 ? PNG : null, { status });
      },
    });
    const result = await dispatch({
      tool: 'read_asset',
      arguments: {
        brain: BRAIN_ID,
        documentId: '22222222-2222-4222-8222-222222222222',
        path: 'img/chart.png',
      },
      client: undefined,
      signal: new AbortController().signal,
    });
    expect(credentials).toEqual([resource]);
    if (succeeds) {
      expect(result.structuredContent).toMatchObject({ localPath: file });
      expect(await readFile(file)).toEqual(PNG);
      expect(downloads).toEqual([link]);
    } else {
      expect(result.structuredContent).toMatchObject({
        error: { code: 'download-failed', retryable: false },
      });
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(downloads).toEqual(status === 403 ? [link] : []);
      if (status === 403)
        expect(result.structuredContent).toMatchObject({
          error: { message: expect.stringContaining('Run read_asset again') },
        });
    }
  },
);

test.each([
  [
    'a loopback rig link',
    'http://127.0.0.1:8787/mcp',
    'http://localhost:8787',
    'http://localhost:8787/v1/p/a.png',
    true,
  ],
  [
    'an IPv6 loopback link, which the sign-in rule refuses over http',
    'http://127.0.0.1:8787/mcp',
    'http://[::1]:8788',
    'http://[::1]:8788/v1/p/a.png',
    false,
  ],
  [
    'a loopback link from a remote deployment on a 127.0.0.1-prefixed name',
    'https://127.0.0.1.attacker.test/mcp',
    'http://localhost:8787',
    'http://localhost:8787/signed',
    false,
  ],
  [
    'a non-loopback http link',
    'http://127.0.0.1:8787/mcp',
    'http://files.example.test',
    'http://files.example.test/signed',
    false,
  ],
  [
    'a loopback link the deployment declares as https',
    'http://127.0.0.1:8787/mcp',
    'https://localhost:8787',
    'http://localhost:8787/signed',
    false,
  ],
  [
    'a loopback link from a remote deployment',
    'https://cloud.example.test/mcp',
    'http://localhost:8787',
    'http://localhost:8787/signed',
    false,
  ],
])(
  'read_asset signed in to %s downloads only from the declared content origin',
  async (_, resource, contentOrigin, link, succeeds) => {
    const home = await mkdtemp(join(tmpdir(), 'ok-loopback-content-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, 'account.json'),
      JSON.stringify({ resource, issuer: new URL(resource).origin, keyringService: 'test' }),
    );
    const downloads: string[] = [];
    const cloud = createAppCloudBrains({
      home,
      env: {},
      fetch: async (url) => {
        if (String(url) === new URL('/.well-known/openknowledge-content', resource).href)
          return Response.json({ origin: contentOrigin });
        downloads.push(String(url));
        return new Response(PNG);
      },
    });
    const file = join(home, 'a.png');
    const result = await cloud.saveReadFile(
      undefined,
      { content: [], structuredContent: { path: 'img/a.png', size: PNG.length, link } },
      file,
      new AbortController().signal,
    );
    if (succeeds) {
      expect(result.structuredContent).toMatchObject({ localPath: file });
      expect(await readFile(file)).toEqual(PNG);
      expect(downloads).toEqual([link]);
    } else {
      expect(result.structuredContent).toMatchObject({
        error: {
          code: 'download-failed',
          retryable: false,
          message: expect.stringContaining('is not trusted by this Cloud deployment'),
        },
      });
      expect(downloads).toEqual([]);
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  },
);

test('an unowned result reports brain resolution even with a signed-in Cloud pointer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-unowned-download-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const resource = 'https://cloud.example.test/mcp';
  const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'account.json'),
    JSON.stringify({
      resource,
      issuer: 'https://cloud.example.test',
      keyringService: 'test-keyring',
    }),
  );
  const downloads: string[] = [];
  const file = join(home, 'a.png');
  const routing = createBrainRouting({
    home,
    startupCwd: home,
    env: {},
    cliAuth: { token: async () => ({ token: 'account-token', expiresAt: Date.now() + 600_000 }) },
    fetch: async (url) => {
      if (url instanceof Request && url.url === resource) {
        const request = await url.json();
        return Response.json({
          jsonrpc: '2.0',
          id: request.id,
          result: { content: [], structuredContent: { brains: [] } },
        });
      }
      if (String(url) === 'https://cloud.example.test/.well-known/openknowledge-content')
        return Response.json({ origin: 'https://files.openknowledgecontent.com' });
      downloads.push(String(url));
      return new Response(PNG);
    },
  });
  const result = await routing.saveReadFile(
    {
      content: [],
      structuredContent: {
        path: 'img/a.png',
        link: 'https://files.openknowledgecontent.com/signed',
      },
    },
    BRAIN_ID,
    file,
    new AbortController().signal,
  );
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'download-failed',
      retryable: true,
      message: expect.stringContaining('brain could not be resolved'),
    },
  });
  expect(downloads).toEqual([]);
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('read_asset --out with a version saves that version’s bytes, checked against that version’s etag', async () => {
  const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const older = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);
  const olderEtag = formatUploadEtag({ kind: 'sha256', value: sha256(older) });
  const cloud = await fakeCloud({
    filesRead: [],
    serve: {
      [assetAt('img/logo.png')]: {
        status: 200,
        body: PNG,
        etag: formatUploadEtag({ kind: 'sha256', value: sha256(PNG) }),
      },
      [`/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/a1/versions/v1/download`]: {
        status: 200,
        body: older,
        etag: olderEtag,
      },
    },
  });
  const folder = await mkdtemp(join(tmpdir(), 'ok-read-version-'));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'logo-v1.png');
  const read = {
    content: [],
    structuredContent: {
      path: 'img/logo.png',
      assetId: 'a1',
      size: older.byteLength,
      etag: olderEtag,
    },
  };

  const saved = await saveReadFile(
    read,
    file,
    {
      linkPolicy: { message: 'No link expected in this version download', retryable: false },
      access: async () => ({
        ok: true,
        brain: { base: `${cloud.origin}/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
        token: 'project-token',
      }),
      fetch,
      signal: new AbortController().signal,
    },
    'v1',
  );

  expect(saved.structuredContent).toMatchObject({ etag: olderEtag, localPath: file });
  expect(await readFile(file)).toEqual(older);
  expect(cloud.fetched).toEqual([
    {
      url: `/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}/assets/a1/versions/v1/download`,
      authorization: 'Bearer project-token',
      delivery: 'bytes',
    },
  ]);
});

test.each([
  ['missing endpoint', () => new Response(null, { status: 404 }), false, 'HTTP 404'],
  ['server failure', () => new Response(null, { status: 503 }), true, 'HTTP 503'],
  [
    'redirect',
    () => new Response(null, { status: 302, headers: { location: 'https://other.test' } }),
    false,
    'redirects are not permitted',
  ],
  ['invalid JSON', () => new Response('<html>error</html>'), false, 'not valid JSON'],
  ['invalid shape', () => Response.json({ origin: 7 }), false, 'no valid HTTPS origin'],
  [
    'credential origin',
    () => Response.json({ origin: 'https://user:pass@files.test' }),
    false,
    'no valid HTTPS origin',
  ],
  [
    'network failure',
    () => {
      throw new TypeError('fetch failed');
    },
    true,
    'could not be reached',
  ],
] as const)(
  'classifies content configuration %s without downloading',
  async (_, respond, retryable, message) => {
    const { cloud, request, file, downloads } = await contentConfigurationDownload(async () =>
      respond(),
    );
    const result = await cloud.saveReadFile(undefined, request, file, new AbortController().signal);
    expect(result.structuredContent).toMatchObject({
      error: { code: 'download-failed', retryable, message: expect.stringContaining(message) },
    });
    expect(downloads).toEqual([]);
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  },
);

async function contentConfigurationDownload(
  respond: (signal: AbortSignal | null | undefined) => Promise<Response>,
) {
  const home = await mkdtemp(join(tmpdir(), 'ok-content-config-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const directory = join(openKnowledgeUserHomeDir(home), 'cloud-cli');
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, 'account.json'),
    JSON.stringify({
      resource: 'https://cloud.example.test/mcp',
      issuer: 'https://cloud.example.test',
      keyringService: 'test',
    }),
  );
  const downloads: string[] = [];
  const cloud = createAppCloudBrains({
    home,
    env: {},
    fetch: async (url, init) => {
      if (String(url) === 'https://cloud.example.test/.well-known/openknowledge-content') {
        expect(init?.redirect).toBe('manual');
        return respond(init?.signal);
      }
      downloads.push(String(url));
      throw new Error('Unexpected download');
    },
  });
  return {
    cloud,
    downloads,
    file: join(home, 'image.png'),
    request: {
      content: [],
      structuredContent: { path: 'image.png', link: 'https://files.test/signed' },
    },
  };
}

test('caller cancellation during content discovery stays cancellation', async () => {
  const cancel = new AbortController();
  const { cloud, request, file, downloads } = await contentConfigurationDownload(async (signal) => {
    cancel.abort(new DOMException('Cancelled by caller', 'AbortError'));
    signal?.throwIfAborted();
    throw new Error('Expected cancellation');
  });
  await expect(cloud.saveReadFile(undefined, request, file, cancel.signal)).rejects.toMatchObject({
    name: 'AbortError',
    message: 'Cancelled by caller',
  });
  expect(downloads).toEqual([]);
});

test('content discovery timeout is retryable and distinct from cancellation', async () => {
  const timedOut = AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'));
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timedOut);
  try {
    const { cloud, request, file } = await contentConfigurationDownload(async (signal) => {
      signal?.throwIfAborted();
      throw new Error('Expected timeout');
    });
    const result = await cloud.saveReadFile(undefined, request, file, new AbortController().signal);
    expect(result.structuredContent).toMatchObject({
      error: { retryable: true, message: expect.stringContaining('timed out') },
    });
  } finally {
    timeout.mockRestore();
  }
});

describe.skipIf(process.platform === 'win32')('read_asset --out access settings', () => {
  const FIRST = Buffer.from('first part of the file, ');
  const REST = Buffer.from('and the rest of it');

  function heldDownload(file: string) {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(FIRST));
      },
      async pull(controller) {
        await released;
        controller.enqueue(new Uint8Array(REST));
        controller.close();
      },
    });
    const saved = saveReadFile(
      {
        content: [],
        structuredContent: {
          path: 'notes/private.txt',
          assetId: 'a1',
          size: FIRST.byteLength + REST.byteLength,
        },
      },
      file,
      {
        linkPolicy: { message: 'No link expected in this brain download', retryable: false },
        access: async () => ({
          ok: true,
          brain: { base: `https://cloud.example.com/brains/${BRAIN_ID}`, brainId: BRAIN_ID },
          token: 'project-token',
        }),
        fetch: (async () => new Response(body, { status: 200 })) as typeof fetch,
        signal: new AbortController().signal,
      },
    );
    return { saved, release };
  }

  async function outFolder(mask: number) {
    const held: ReturnType<typeof heldDownload>[] = [];
    let folder: string | undefined;
    const previous = process.umask(mask);
    onTestFinished(async () => {
      for (const download of held) download.release();
      await Promise.allSettled(held.map((download) => download.saved));
      process.umask(previous);
      if (folder !== undefined) await rm(folder, { recursive: true, force: true });
    });
    folder = await mkdtemp(join(tmpdir(), 'ok-read-out-mode-'));
    await chmod(folder, 0o755);
    const path = folder;
    return {
      path,
      download(file: string) {
        const download = heldDownload(file);
        held.push(download);
        return download;
      },
    };
  }

  async function arrivingCopy(
    folder: string,
    name: string,
    saved: Promise<unknown>,
    signal: AbortSignal,
  ) {
    let settled = false;
    saved.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (;;) {
      signal.throwIfAborted();
      for (const entry of await readdir(folder)) {
        if (entry === name) continue;
        const held = await stat(join(folder, entry)).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
          throw error;
        });
        if (held?.size === FIRST.byteLength) return { entry, held };
      }
      if (settled)
        throw new Error(
          `The save settled before its first bytes arrived: ${JSON.stringify(await saved)}`,
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  test.for([
    { label: '0600', mode: 0o600 },
    { label: '0640', mode: 0o640 },
  ])(
    'over a file with mode $label, the arriving bytes are readable only by their owner and the saved file keeps mode $label',
    async ({ mode }, { signal }) => {
      const out = await outFolder(0o022);
      const file = join(out.path, 'private.txt');
      await writeFile(file, 'what the person had before');
      await chmod(file, mode);

      const { saved, release } = out.download(file);
      const arriving = await arrivingCopy(out.path, 'private.txt', saved, signal);
      release();
      const result = await saved;

      expect.soft(arriving.held.mode & 0o777).toBe(0o600);
      expect(result.structuredContent).toMatchObject({ localPath: file });
      expect(await readFile(file)).toEqual(Buffer.concat([FIRST, REST]));
      expect((await stat(file)).mode & 0o777).toBe(mode);
      expect(await readdir(out.path)).toEqual(['private.txt']);
    },
  );

  test.for([
    { mask: 0o022, label: '022', expected: 0o644 },
    { mask: 0o077, label: '077', expected: 0o600 },
  ])(
    'under umask $label, to a path with no file there, the saved file gets the access settings of any new file',
    async ({ mask, expected }) => {
      const out = await outFolder(mask);
      const file = join(out.path, 'new.txt');
      const control = join(out.path, 'control.txt');
      await writeFile(control, '');

      const { saved, release } = out.download(file);
      release();
      const result = await saved;

      expect(result.structuredContent).toMatchObject({ localPath: file });
      expect(await readFile(file)).toEqual(Buffer.concat([FIRST, REST]));
      expect((await stat(file)).mode & 0o777).toBe((await stat(control)).mode & 0o777);
      expect((await stat(file)).mode & 0o777).toBe(expected);
    },
  );

  test('a file that takes the place of the arriving copy during the download keeps its own access settings', async ({
    signal,
  }) => {
    const out = await outFolder(0o022);
    const file = join(out.path, 'private.txt');
    await writeFile(file, 'what the person had before');
    await chmod(file, 0o640);
    const other = join(out.path, 'other.txt');
    await writeFile(other, 'someone else');
    await chmod(other, 0o600);

    const { saved, release } = out.download(file);
    const arriving = await arrivingCopy(out.path, 'private.txt', saved, signal);
    await rm(join(out.path, arriving.entry));
    await symlink(other, join(out.path, arriving.entry));
    release();
    await saved;

    expect((await stat(other)).mode & 0o777).toBe(0o600);
    expect(await readFile(other, 'utf8')).toBe('someone else');
  });

  test('when --out is a link to a folder, the link is replaced by the file with the access settings of any new file', async () => {
    const out = await outFolder(0o022);
    const elsewhere = join(out.path, 'elsewhere');
    await mkdir(elsewhere);
    await chmod(elsewhere, 0o755);
    const file = join(out.path, 'linked.txt');
    await symlink(elsewhere, file);

    const { saved, release } = out.download(file);
    release();
    const result = await saved;

    expect(result.structuredContent).toMatchObject({ localPath: file });
    expect((await lstat(file)).isFile()).toBe(true);
    expect(await readFile(file)).toEqual(Buffer.concat([FIRST, REST]));
    expect((await stat(file)).mode & 0o777).toBe(0o644);
  });

  test('when --out is a link that points to itself, the link is replaced by the saved file', async () => {
    const out = await outFolder(0o022);
    const file = join(out.path, 'loop.txt');
    await symlink('loop.txt', file);

    const { saved, release } = out.download(file);
    release();
    const result = await saved;

    expect(result.structuredContent).toMatchObject({ localPath: file });
    expect((await lstat(file)).isFile()).toBe(true);
    expect(await readFile(file)).toEqual(Buffer.concat([FIRST, REST]));
    expect((await stat(file)).mode & 0o777).toBe(0o644);
  });

  test('to a path with no file there, a folder with room for only one more file still receives the saved file', async () => {
    const out = await outFolder(0o022);
    const file = join(out.path, 'new.txt');
    const control = join(out.path, 'control.txt');
    await writeFile(control, '');
    onTestFinished(() => {
      fsFaults.inodeQuota = undefined;
    });
    fsFaults.inodeQuota = { folder: out.path, entries: 2 };

    const { saved, release } = out.download(file);
    release();
    const result = await saved;

    expect(result.structuredContent).toMatchObject({ localPath: file });
    expect(await readFile(file)).toEqual(Buffer.concat([FIRST, REST]));
    expect((await stat(file)).mode & 0o777).toBe((await stat(control)).mode & 0o777);
    expect((await readdir(out.path)).sort()).toEqual(['control.txt', 'new.txt']);
    await expect(open(join(out.path, 'third.txt'), 'wx')).rejects.toMatchObject({
      code: 'EDQUOT',
    });
  });

  test('to a path with no file there, a folder whose filesystem fails to close a file nothing was written to reports the failure and keeps no file', async () => {
    const out = await outFolder(0o022);
    const file = join(out.path, 'new.txt');
    onTestFinished(() => {
      fsFaults.closeFailsWhenUnwritten = false;
    });
    fsFaults.closeFailsWhenUnwritten = true;

    const { saved, release } = out.download(file);
    release();
    const result = await saved;

    expect(result.structuredContent).toMatchObject({
      error: {
        code: 'download-failed',
        retryable: false,
        message: `notes/private.txt could not be saved to ${file} (EIO).`,
      },
    });
    expect(await readdir(out.path)).toEqual([]);
  });
});

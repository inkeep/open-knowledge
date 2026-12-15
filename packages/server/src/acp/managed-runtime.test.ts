import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { getLogger } from '../logger.ts';
import { shaForFile } from './archive.ts';
import {
  expectTunnelledThrough,
  recordingDispatchers,
  startTunnelRecorder,
  stubProxyEnv,
} from './env-proxy.test-helper.ts';
import { MINIMUM_NPX_NODE_MAJOR } from './launch.ts';
import {
  describeRuntime,
  ensureManagedRuntime,
  findManagedRuntime,
  quarantineManagedRuntime,
  RuntimeInstallError,
  runtimeForInterpreter,
} from './managed-runtime.ts';

const log = getLogger('managed-runtime-test');
const MANAGED_NODE_VERSION = describeRuntime('node').version;

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'managed-runtime-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function buildTarball(
  dir: string,
  innerDir: string,
  files: string[],
  label?: string,
): { bytes: Buffer; sha: string } {
  const treeRoot = join(dir, `tree-${innerDir}`);
  const inner = join(treeRoot, innerDir);
  mkdirSync(inner, { recursive: true });
  for (const f of files) {
    const path = join(inner, f);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, `#!/bin/sh\necho ${label ?? f}\n`, { mode: 0o755 });
  }
  const tarPath = join(dir, `${innerDir}.tar.gz`);
  execFileSync('tar', ['-czf', tarPath, '-C', treeRoot, innerDir]);
  const bytes = readFileSync(tarPath);
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}

const NODE_NAMES = [
  'darwin-arm64.tar.gz',
  'darwin-x64.tar.gz',
  'linux-arm64.tar.gz',
  'linux-x64.tar.gz',
  'win-x64.zip',
  'win-arm64.zip',
];

function makeFetch(bytes: Buffer, sha: string): typeof fetch {
  return (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith('SHASUMS256.txt')) {
      const body = `${NODE_NAMES.map((n) => `${sha}  node-${MANAGED_NODE_VERSION}-${n}`).join('\n')}\n`;
      return new Response(body, { status: 200 });
    }
    if (u.endsWith('.sha256')) {
      const base = u.slice(u.lastIndexOf('/') + 1, -'.sha256'.length);
      return new Response(`${sha}  ${base}\n`, { status: 200 });
    }
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
  }) as unknown as typeof fetch;
}

function heldArchiveFetch(bytes: Buffer, sha: string) {
  const published = makeFetch(bytes, sha);
  const firstArchive = Promise.withResolvers<{
    stream: ReadableStreamDefaultController<Uint8Array>;
    signal: AbortSignal | undefined;
  }>();
  let archiveRequests = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('SHASUMS256.txt')) return published(input, init);
    archiveRequests += 1;
    if (archiveRequests > 1) return published(input, init);
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        signal?.addEventListener('abort', () => stream.error(signal.reason));
        firstArchive.resolve({ stream, signal });
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
  }) as typeof fetch;
  return { fetchImpl, firstArchive: firstArchive.promise, archiveRequests: () => archiveRequests };
}

describe('shaForFile', () => {
  test('parses a multi-line SHASUMS body by basename', () => {
    const body = [
      'aaaa  node-v1-darwin-arm64.tar.gz',
      `${'b'.repeat(64)}  node-v1-linux-x64.tar.gz`,
    ].join('\n');
    expect(shaForFile(body, 'node-v1-linux-x64.tar.gz')).toBe('b'.repeat(64));
  });

  test('handles a binary-mode marker and a path prefix on the name', () => {
    const body = `${'c'.repeat(64)}  *dist/uv-x86_64-apple-darwin.tar.gz`;
    expect(shaForFile(body, 'uv-x86_64-apple-darwin.tar.gz')).toBe('c'.repeat(64));
  });

  test('returns null when the file is absent', () => {
    expect(shaForFile(`${'d'.repeat(64)}  other.tar.gz`, 'missing.tar.gz')).toBeNull();
  });

  test('ignores lines that are not a valid checksum', () => {
    expect(shaForFile('not-a-checksum  node.tar.gz', 'node.tar.gz')).toBeNull();
  });
});

describe('descriptors', () => {
  test('runtimeForInterpreter maps npx→node, uvx→uv', () => {
    expect(runtimeForInterpreter('npx')).toBe('node');
    expect(runtimeForInterpreter('uvx')).toBe('uv');
  });
  test('describeRuntime carries the download disclosure', () => {
    const node = describeRuntime('node');
    expect(node.displayName).toBe('Node.js');
    expect(node.provides).toBe('npx');
    expect(node.sourceHost).toBe('nodejs.org');
    expect(node.approxSizeMB).toBeGreaterThan(0);
    expect(describeRuntime('uv').provides).toBe('uvx');
  });

  test('the pinned managed Node satisfies the npx compatibility floor', () => {
    const major = Number.parseInt(describeRuntime('node').version.replace(/^v/, ''), 10);
    expect(major).toBeGreaterThanOrEqual(MINIMUM_NPX_NODE_MAJOR);
  });
});

describe('findManagedRuntime', () => {
  test('returns null when nothing is installed', async () => {
    const root = tmp();
    expect(await findManagedRuntime('node', root)).toBeNull();
  });
});

describe('ensureManagedRuntime', () => {
  test('downloads the security release instead of reusing a vulnerable cached Node', async () => {
    const stage = tmp();
    const root = tmp();
    const legacyBin = join(root, 'node', 'v24.18.0', 'legacy', 'bin');
    mkdirSync(legacyBin, { recursive: true });
    const legacyLauncher = '#!/bin/sh\necho legacy\n';
    writeFileSync(join(legacyBin, 'node'), legacyLauncher, { mode: 0o755 });
    writeFileSync(join(legacyBin, 'npx'), legacyLauncher, { mode: 0o755 });
    expect(await findManagedRuntime('node', root)).toBeNull();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const fetchImpl = makeFetch(bytes, sha);
    const requested: string[] = [];

    const runtime = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: async (input, init) => {
        requested.push(String(input));
        return fetchImpl(input, init);
      },
    });

    expect(describeRuntime('node').version).toBe('v24.24.0');
    expect(requested).toContain('https://nodejs.org/dist/v24.24.0/SHASUMS256.txt');
    expect(
      requested.some((url) => url.startsWith('https://nodejs.org/dist/v24.24.0/node-v24.24.0-')),
    ).toBe(true);
    if (runtime.kind !== 'node') throw new Error('unreachable');
    expect(runtime.npxBin.startsWith(join(root, 'node', 'v24.24.0'))).toBe(true);
    expect((await findManagedRuntime('node', root))?.npxBin).toBe(runtime.npxBin);
    expect(readFileSync(join(legacyBin, 'npx'), 'utf8')).toBe(legacyLauncher);
  });

  test('downloads, verifies, installs, and locates the launcher (node)', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const runtime = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
    });
    expect(runtime.kind).toBe('node');
    if (runtime.kind !== 'node') throw new Error('unreachable');
    expect(existsSync(runtime.npxBin)).toBe(true);
    expect(runtime.npxBin.endsWith('npx')).toBe(true);
    expect(existsSync(join(runtime.binDir, 'node'))).toBe(true);
    const found = await findManagedRuntime('node', root);
    expect(found?.npxBin).toBe(runtime.npxBin);
  });

  test('downloads the runtime archive and its checksums through the proxy the environment names', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url);
    const { bytes, sha } = buildTarball(tmp(), 'node-vTEST', ['bin/node', 'bin/npx']);
    const recorded = recordingDispatchers(makeFetch(bytes, sha));

    await ensureManagedRuntime('node', log, { root: tmp(), fetchImpl: recorded.fetchImpl });

    const dispatchers = [...recorded.dispatchers.values()];
    expect(dispatchers).toHaveLength(2);
    expect(dispatchers[0]).toBe(dispatchers[1]);
    await expectTunnelledThrough(dispatchers[0], proxy);
  });

  test('stages the install beside the destination before downloading', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const baseFetch = makeFetch(bytes, sha);
    let observedStagingDir: string | undefined;
    const inspectingFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      observedStagingDir = readdirSync(join(root, 'node')).find((name) =>
        name.startsWith('.install-'),
      );
      return baseFetch(input, init);
    }) as typeof fetch;

    await ensureManagedRuntime('node', log, { root, fetchImpl: inspectingFetch });

    expect(observedStagingDir).toBeDefined();
    expect(readdirSync(join(root, 'node'))).not.toContain(observedStagingDir);
  });

  test('removes crash-orphaned staging directories on the next install', async () => {
    const stage = tmp();
    const root = tmp();
    const staleDir = join(root, 'node', `.install-${MANAGED_NODE_VERSION}-orphaned`);
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'partial-archive'), 'partial');
    const staleTime = new Date(Date.now() - 25 * 60 * 60 * 1_000);
    utimesSync(staleDir, staleTime, staleTime);
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);

    await ensureManagedRuntime('node', log, { root, fetchImpl: makeFetch(bytes, sha) });

    expect(existsSync(staleDir)).toBe(false);
  });

  test('adopts the runtime another installer committed while this one downloaded', async () => {
    const stage = tmp();
    const root = tmp();
    const versionDir = join(root, 'node', describeRuntime('node').version);
    const ours = buildTarball(stage, 'node-vOURS', ['bin/node', 'bin/npx'], 'ours');

    const runtime = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(ours.bytes, ours.sha),
      beforeCommit: async () => {
        const binDir = join(versionDir, 'theirs', 'bin');
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, 'npx'), '#!/bin/sh\necho theirs\n', { mode: 0o755 });
      },
    });

    if (runtime.kind !== 'node') throw new Error('unreachable');
    expect(readFileSync(runtime.npxBin, 'utf8')).toBe('#!/bin/sh\necho theirs\n');
    expect(readdirSync(join(root, 'node')).some((name) => name.startsWith('.install-'))).toBe(
      false,
    );
  });

  test('concurrent installs of one runtime share one download and its progress', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const held = heldArchiveFetch(bytes, sha);
    const firstProgress = Promise.withResolvers<void>();
    const secondProgress: number[] = [];

    const first = ensureManagedRuntime('node', log, {
      root,
      fetchImpl: held.fetchImpl,
      onProgress: () => firstProgress.resolve(),
    });
    const archive = await held.firstArchive;
    const half = Math.floor(bytes.length / 2);
    archive.stream.enqueue(new Uint8Array(bytes.subarray(0, half)));
    await firstProgress.promise;
    const second = ensureManagedRuntime('node', log, {
      root,
      fetchImpl: held.fetchImpl,
      onProgress: (p) => secondProgress.push(p.receivedBytes),
    });
    archive.stream.enqueue(new Uint8Array(bytes.subarray(half)));
    archive.stream.close();
    const [firstRuntime, secondRuntime] = await Promise.all([first, second]);

    expect(held.archiveRequests()).toBe(1);
    expect(secondRuntime).toEqual(firstRuntime);
    expect(secondProgress.at(-1)).toBe(bytes.length);
    expect(await findManagedRuntime('node', root)).toEqual(firstRuntime);
  });

  test('a failed download reaches every waiter and the next install tries again', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const published = makeFetch(bytes, sha);
    let archivePublished = false;
    let archiveRequests = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('SHASUMS256.txt')) return published(input, init);
      archiveRequests += 1;
      return archivePublished ? published(input, init) : new Response('gone', { status: 404 });
    }) as typeof fetch;

    const failures = await Promise.all([
      ensureManagedRuntime('node', log, { root, fetchImpl }).catch((err: unknown) => err),
      ensureManagedRuntime('node', log, { root, fetchImpl }).catch((err: unknown) => err),
    ]);

    expect(archiveRequests).toBe(1);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(RuntimeInstallError);
      expect((failure as Error).message).toMatch(/HTTP 404/);
    }

    archivePublished = true;
    const runtime = await ensureManagedRuntime('node', log, { root, fetchImpl });

    expect(archiveRequests).toBe(2);
    expect(await findManagedRuntime('node', root)).toEqual(runtime);
  });

  test('a caller that stops waiting leaves the shared download running for the others', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const held = heldArchiveFetch(bytes, sha);
    const staying = ensureManagedRuntime('node', log, { root, fetchImpl: held.fetchImpl });
    const archive = await held.firstArchive;
    const leaving = new AbortController();
    const left = ensureManagedRuntime('node', log, {
      root,
      fetchImpl: held.fetchImpl,
      signal: leaving.signal,
    }).catch((err: unknown) => err);

    leaving.abort(new Error('caller went away'));

    expect(await left).toBeInstanceOf(RuntimeInstallError);
    expect(archive.signal?.aborted).toBe(false);
    archive.stream.enqueue(new Uint8Array(bytes));
    archive.stream.close();
    const runtime = await staying;
    expect(held.archiveRequests()).toBe(1);
    expect(await findManagedRuntime('node', root)).toEqual(runtime);
  });

  test('the download stops once every caller has stopped waiting', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const held = heldArchiveFetch(bytes, sha);
    const firstCaller = new AbortController();
    const secondCaller = new AbortController();
    const first = ensureManagedRuntime('node', log, {
      root,
      fetchImpl: held.fetchImpl,
      signal: firstCaller.signal,
    }).catch((err: unknown) => err);
    const archive = await held.firstArchive;
    const second = ensureManagedRuntime('node', log, {
      root,
      fetchImpl: held.fetchImpl,
      signal: secondCaller.signal,
    }).catch((err: unknown) => err);

    firstCaller.abort(new Error('first caller went away'));
    expect(archive.signal?.aborted).toBe(false);
    secondCaller.abort(new Error('second caller went away'));
    expect(archive.signal?.aborted).toBe(true);

    expect(await first).toBeInstanceOf(RuntimeInstallError);
    expect(await second).toBeInstanceOf(RuntimeInstallError);
    expect(held.archiveRequests()).toBe(1);
    expect(await findManagedRuntime('node', root)).toBeNull();
  });

  test('adopts a completed runtime when the commit lock times out', async () => {
    const stage = tmp();
    const root = tmp();
    const versionDir = join(root, 'node', describeRuntime('node').version);
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);

    const runtime = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
      commitLockTimeoutMs: 100,
      beforeCommit: async () => {
        const binDir = join(versionDir, 'winner', 'bin');
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, 'npx'), '#!/bin/sh\n', { mode: 0o755 });
        writeFileSync(`${versionDir}.install.lock`, 'held');
        const future = new Date(Date.now() + 60_000);
        utimesSync(`${versionDir}.install.lock`, future, future);
      },
    });

    expect(runtime.kind).toBe('node');
    if (runtime.kind !== 'node') throw new Error('unreachable');
    expect(runtime.npxBin).toBe(join(versionDir, 'winner', 'bin', 'npx'));
  });

  test('throws when the commit lock times out without an installed winner', async () => {
    const stage = tmp();
    const root = tmp();
    const versionDir = join(root, 'node', describeRuntime('node').version);
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);

    const error = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
      commitLockTimeoutMs: 100,
      beforeCommit: async () => {
        writeFileSync(`${versionDir}.install.lock`, 'held');
        const future = new Date(Date.now() + 60_000);
        utimesSync(`${versionDir}.install.lock`, future, future);
      },
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RuntimeInstallError);
    expect(error).toHaveProperty('message', expect.stringContaining('Could not acquire file lock'));
  });

  test('downloads and installs uv via its per-asset .sha256', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'uv-TEST', ['uv', 'uvx']);
    const runtime = await ensureManagedRuntime('uv', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
    });
    expect(runtime.kind).toBe('uv');
    if (runtime.kind !== 'uv') throw new Error('unreachable');
    expect(existsSync(runtime.uvxBin)).toBe(true);
    expect(existsSync(join(runtime.binDir, 'uv'))).toBe(true);
  });

  test('reuses an installed runtime without re-fetching', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    await ensureManagedRuntime('node', log, { root, fetchImpl: makeFetch(bytes, sha) });
    const throwingFetch = (async () => {
      throw new Error('should not fetch');
    }) as unknown as typeof fetch;
    const again = await ensureManagedRuntime('node', log, { root, fetchImpl: throwingFetch });
    expect(again.kind).toBe('node');
  });

  test('rejects an archive that contains no usable launcher', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/notlauncher']);

    const error = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RuntimeInstallError);
    expect((error as Error).message).toContain('no usable launcher');
    expect(await findManagedRuntime('node', root)).toBeNull();
  });

  test('stops the archive download when the checksum list cannot be fetched', async () => {
    const root = tmp();
    let archiveSignal: AbortSignal | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('SHASUMS256') || String(url).endsWith('.sha256')) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return new Response('missing', { status: 404 });
      }
      archiveSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-length': '1048576' } });
    }) as unknown as typeof fetch;

    const error = await ensureManagedRuntime('node', log, { root, fetchImpl }).catch(
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(RuntimeInstallError);
    expect((error as Error).message).toMatch(/HTTP 404/);
    expect(archiveSignal?.aborted).toBe(true);
  });

  test('preserves the underlying failure as the error cause', async () => {
    const root = tmp();
    const failure = new Error('network unreachable');
    const failingFetch = (async () => {
      throw failure;
    }) as unknown as typeof fetch;

    const error = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: failingFetch,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(RuntimeInstallError);
    expect((error as Error).cause).toBe(failure);
  });

  test('rejects a checksum mismatch and installs nothing', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    const wrongSha = 'e'.repeat(64);
    await expect(
      ensureManagedRuntime('node', log, { root, fetchImpl: makeFetch(bytes, wrongSha) }),
    ).rejects.toThrow(RuntimeInstallError);
    expect(await findManagedRuntime('node', root)).toBeNull();
  });
});

describe('quarantineManagedRuntime', () => {
  test('clears the way for a re-download and drops the damaged tree', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
    await ensureManagedRuntime('node', log, { root, fetchImpl: makeFetch(bytes, sha) });
    expect(await findManagedRuntime('node', root)).not.toBeNull();

    expect(await quarantineManagedRuntime('node', log, root)).toBe(true);

    expect(await findManagedRuntime('node', root)).toBeNull();
    expect(readdirSync(join(root, 'node'))).toHaveLength(0);
    const again = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: makeFetch(bytes, sha),
    });
    expect(existsSync(again.kind === 'node' ? again.npxBin : again.uvxBin)).toBe(true);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports failure instead of pretending the tree is gone',
    async () => {
      const stage = tmp();
      const root = tmp();
      const { bytes, sha } = buildTarball(stage, 'node-vTEST', ['bin/node', 'bin/npx']);
      await ensureManagedRuntime('node', log, { root, fetchImpl: makeFetch(bytes, sha) });
      const kindDir = join(root, 'node');
      chmodSync(kindDir, 0o500);
      try {
        expect(await quarantineManagedRuntime('node', log, root)).toBe(false);
        expect(await findManagedRuntime('node', root)).not.toBeNull();
      } finally {
        chmodSync(kindDir, 0o700);
      }
    },
  );

  test('treats an already-absent runtime as cleared', async () => {
    expect(await quarantineManagedRuntime('node', log, tmp())).toBe(true);
  });
});

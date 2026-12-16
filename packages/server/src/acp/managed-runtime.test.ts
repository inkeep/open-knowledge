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
import { pinRuntimeFixture } from './runtime-pins.test-helper.ts';
import { runtimePins } from './runtime-pins.ts';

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

function makeFetch(bytes: Buffer, sha: string, kind: 'node' | 'uv' = 'node'): typeof fetch {
  pinRuntimeFixture(kind, sha);
  return async () =>
    new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { 'content-length': String(bytes.length) },
    });
}

function heldArchiveFetch(bytes: Buffer, sha: string) {
  const published = makeFetch(bytes, sha);
  const firstArchive = Promise.withResolvers<{
    stream: ReadableStreamDefaultController<Uint8Array>;
    signal: AbortSignal | undefined;
  }>();
  let archiveRequests = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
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

describe('descriptors', () => {
  test.each([
    ['darwin-arm64', 'darwin-arm64.tar.gz', 'aarch64-apple-darwin.tar.gz'],
    ['darwin-x64', 'darwin-x64.tar.gz', 'x86_64-apple-darwin.tar.gz'],
    ['linux-arm64', 'linux-arm64.tar.gz', 'aarch64-unknown-linux-gnu.tar.gz'],
    ['linux-x64', 'linux-x64.tar.gz', 'x86_64-unknown-linux-gnu.tar.gz'],
    ['win32-arm64', 'win-arm64.zip', 'aarch64-pc-windows-msvc.zip'],
    ['win32-x64', 'win-x64.zip', 'x86_64-pc-windows-msvc.zip'],
  ] as const)('pins Node and uv archives for %s', (target, node, uv) => {
    expect(runtimePins.node.targets[target]).toEqual({
      filename: `node-${MANAGED_NODE_VERSION}-${node}`,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(runtimePins.uv.targets[target]).toEqual({
      filename: `uv-${uv}`,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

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
  test('rejects a different uv archive before extracting it, even when the host publishes its matching checksum', async () => {
    const root = tmp();
    const bytes = Buffer.from('these bytes are not an archive the extractor can read');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const requested: string[] = [];
    await expect(
      ensureManagedRuntime('uv', log, {
        root,
        fetchImpl: async (input) => {
          const url = String(input);
          requested.push(url);
          if (url.endsWith('.sha256')) {
            const filename = url.slice(url.lastIndexOf('/') + 1, -'.sha256'.length);
            return new Response(`${sha}  ${filename}\n`);
          }
          return new Response(new Uint8Array(bytes));
        },
      }),
    ).rejects.toThrow(/checksum mismatch for uv-/);
    expect(requested).toEqual([expect.stringMatching(/\/uv-[^/]+\.(tar\.gz|zip)$/)]);
    expect(await findManagedRuntime('uv', root)).toBeNull();
  });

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

    const os = process.platform === 'win32' ? 'win' : process.platform;
    const extension = process.platform === 'win32' ? 'zip' : 'tar.gz';
    expect(requested).toEqual([
      `https://nodejs.org/dist/${MANAGED_NODE_VERSION}/node-${MANAGED_NODE_VERSION}-${os}-${process.arch}.${extension}`,
    ]);
    if (runtime.kind !== 'node') throw new Error('unreachable');
    expect(runtime.npxBin.startsWith(join(root, 'node', MANAGED_NODE_VERSION))).toBe(true);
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

  test('downloads the runtime archive through the proxy the environment names', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url);
    const { bytes, sha } = buildTarball(tmp(), 'node-vTEST', ['bin/node', 'bin/npx']);
    const recorded = recordingDispatchers(makeFetch(bytes, sha));

    await ensureManagedRuntime('node', log, { root: tmp(), fetchImpl: recorded.fetchImpl });

    const dispatchers = [...recorded.dispatchers.values()];
    expect(dispatchers).toHaveLength(1);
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

  test('downloads and installs uv using only the pinned archive', async () => {
    const stage = tmp();
    const root = tmp();
    const { bytes, sha } = buildTarball(stage, 'uv-TEST', ['uv', 'uvx']);
    const serve = makeFetch(bytes, sha, 'uv');
    const requested: string[] = [];
    const runtime = await ensureManagedRuntime('uv', log, {
      root,
      fetchImpl: async (input, init) => {
        requested.push(String(input));
        return serve(input, init);
      },
    });
    expect(requested).toEqual([
      expect.stringMatching(
        /^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/[^/]+\/uv-[^/]+\.(tar\.gz|zip)$/,
      ),
    ]);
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

  test('preserves the underlying failure as the error cause', async () => {
    const root = tmp();
    const failure = new Error('network unreachable');
    const failingFetch = (async () => {
      throw failure;
    }) as unknown as typeof fetch;

    const error = await ensureManagedRuntime('node', log, {
      root,
      fetchImpl: failingFetch,
      downloadTiming: { retryDelayMs: 0 },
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

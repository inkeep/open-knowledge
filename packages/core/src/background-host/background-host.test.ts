import { execFile, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';
import {
  backgroundHostPaths,
  ensureGatewayToken,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  inspectGatewayDiscovery,
  LAUNCH_REQUEST_MAX_AGE_MS,
  readAndClearLaunchRequest,
  readClientInfo,
  readGatewayDiscovery,
  readGatewayToken,
  readLaunchRequest,
  rotateGatewayToken,
  writeClientInfo,
  writeLaunchRequest,
} from './index.ts';
import {
  BRAIN_CHECK_EXIT_WAIT_MS,
  BRAIN_STOP_WAIT_MS,
  DRAINED_STOP_GRACE_MS,
  HOST_EXIT_BUDGET_MS,
  HOST_STOP_WAIT_MS,
  REGISTERED_KILL_WAIT_MS,
  REGISTERED_RETIRE_WAIT_MS,
  REGISTERED_TERM_GRACE_MS,
  RETIRE_ANSWER_WAIT_MS,
  SERVER_STOP_GRACE_MS,
  STOP_RETIRE_WAIT_MS,
  SYNC_CHILD_STOP_BUDGET_MS,
} from './stop-budget.ts';

const posix = process.platform !== 'win32';

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-bg-'));
  chmodSync(home, 0o700);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('per-channel background host settings', () => {
  test('each channel has its own fixed gateway port and enables the background host', () => {
    expect(
      Object.fromEntries(
        Object.entries(DESKTOP_PRODUCTS).map(([name, product]) => [
          name,
          [product.gatewayPort, product.backgroundHost],
        ]),
      ),
    ).toEqual({
      stable: [24817, true],
      beta: [24818, true],
      cloud: [24819, true],
      dev: [24820, true],
      oss: [24821, true],
    });
  });

  test('paths live under the channel home, so two channels never share a file', () => {
    const cloud = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home, 'darwin');
    const beta = backgroundHostPaths(DESKTOP_PRODUCTS.beta, home, 'darwin');
    expect(cloud.discoveryPath).toBe(join(home, '.openknowledge-cloud', 'run', 'gateway.lock'));
    expect(cloud.tokenPath).toBe(join(home, '.openknowledge-cloud', 'run', 'gateway.token'));
    expect(cloud.controlSocketPath).toBe(join(home, '.openknowledge-cloud', 'run', 'host.sock'));
    expect(beta.discoveryPath).not.toBe(cloud.discoveryPath);
    expect(beta.controlSocketPath).not.toBe(cloud.controlSocketPath);
  });

  test.runIf(posix)(
    'a HOME whose state root links to another home resolves to that home, so both callers address one host',
    () => {
      const real = join(realpathSync(home), 'real');
      const borrowed = join(home, 'agent-sandbox', 'x'.repeat(60));
      mkdirSync(join(real, '.openknowledge-cloud'), { recursive: true });
      mkdirSync(borrowed, { recursive: true });
      symlinkSync(join(real, '.openknowledge-cloud'), join(borrowed, '.openknowledge-cloud'));
      expect(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, borrowed, 'darwin')).toEqual(
        backgroundHostPaths(DESKTOP_PRODUCTS.cloud, real, 'darwin'),
      );
    },
  );

  test.runIf(posix)(
    'a state root linked to a folder with another name stays unresolved and is refused for the run files',
    () => {
      const target = join(realpathSync(home), 'ok-state');
      const borrowed = join(home, 'agent-sandbox');
      mkdirSync(target, { recursive: true, mode: 0o700 });
      mkdirSync(borrowed, { recursive: true });
      symlinkSync(target, join(borrowed, '.openknowledge-cloud'));
      const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, borrowed, 'darwin');
      expect(paths.home).toBe(borrowed);
      expect(paths.stateRoot).toBe(join(borrowed, '.openknowledge-cloud'));
      expect(() => ensureGatewayToken(paths)).toThrow();
      expect(readdirSync(target)).toEqual([]);
    },
  );

  test('a control socket path too long for the OS falls back to a per-home /tmp path or a named pipe', () => {
    const deep = join(home, 'x'.repeat(120));
    const darwin = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, deep, 'darwin').controlSocketPath;
    expect(darwin).toMatch(/^\/tmp\/openknowledge-[0-9a-f]{16}\/host\.sock$/);
    expect(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, deep, 'darwin').controlSocketPath).toBe(
      darwin,
    );
    expect(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home, 'win32').controlSocketPath).toMatch(
      /^\\\\\.\\pipe\\openknowledge-host-[0-9a-f]{16}$/,
    );
  });
});

test('the long-home socket path matches the one the Swift menu bar derives for the same home', () => {
  const long = `/Users/${'x'.repeat(90)}`;
  expect(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, long, 'darwin').controlSocketPath).toBe(
    '/tmp/openknowledge-10dd53c580f5d0ae/host.sock',
  );
  expect(
    backgroundHostPaths(DESKTOP_PRODUCTS.cloud, '/Users/tim', 'darwin').controlSocketPath,
  ).toBe('/Users/tim/.openknowledge-cloud/run/host.sock');
});

test('a brain stop request waits past the longest retirement of one brain server', () => {
  const retirement = Math.max(
    RETIRE_ANSWER_WAIT_MS + STOP_RETIRE_WAIT_MS + DRAINED_STOP_GRACE_MS,
    RETIRE_ANSWER_WAIT_MS + SERVER_STOP_GRACE_MS,
    RETIRE_ANSWER_WAIT_MS + STOP_RETIRE_WAIT_MS + SERVER_STOP_GRACE_MS,
  );
  expect(BRAIN_STOP_WAIT_MS).toBe(retirement + 2_000);
});

test('the host exit budget covers folder sync, the brain-check helpers, the registered reap and the untimed steps, and no brain retirement', () => {
  const registeredBudget =
    Math.max(REGISTERED_RETIRE_WAIT_MS, REGISTERED_TERM_GRACE_MS + REGISTERED_KILL_WAIT_MS) + 2_000;
  const hostBudget =
    SYNC_CHILD_STOP_BUDGET_MS + BRAIN_CHECK_EXIT_WAIT_MS + registeredBudget + 5_000;
  expect(HOST_EXIT_BUDGET_MS).toBe(hostBudget);
  expect(HOST_STOP_WAIT_MS).toBe(HOST_EXIT_BUDGET_MS + 2_000);
});

describe.runIf(posix)('gateway token', () => {
  test('is created once as a private file and survives later starts', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const token = ensureGatewayToken(paths);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(statSync(paths.tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(paths.runDir).mode & 0o777).toBe(0o700);
    expect(ensureGatewayToken(paths)).toBe(token);
  });

  test('rotation replaces the token and keeps the file private', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const first = ensureGatewayToken(paths);
    const second = rotateGatewayToken(paths);
    expect(second).not.toBe(first);
    expect(readGatewayToken(paths.tokenPath)).toBe(second);
    expect(statSync(paths.tokenPath).mode & 0o777).toBe(0o600);
  });

  test('concurrent first starts all return the token that ends up on disk', async () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const module = pathToFileURL(join(import.meta.dirname, 'gateway', 'token.ts')).href;
    const script = `const { ensureGatewayToken } = await import(${JSON.stringify(module)}); process.stdout.write(ensureGatewayToken(${JSON.stringify(paths)}));`;
    const tokens = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          new Promise<string>((resolve, reject) =>
            execFile(process.execPath, ['--input-type=module', '-e', script], (error, stdout) =>
              error ? reject(error) : resolve(stdout),
            ),
          ),
      ),
    );
    expect(new Set(tokens)).toEqual(new Set([readGatewayToken(paths.tokenPath)]));
    expect(readdirSync(paths.runDir)).toEqual(['gateway.token']);
  });

  test('an unreadable token file is replaced rather than trusted', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    writeFileSync(paths.tokenPath, 'short', { mode: 0o600 });
    const token = ensureGatewayToken(paths);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readGatewayToken(paths.tokenPath)).toBe(token);
  });
});

test('gateway discovery returns a live address and leaves an exited holder undiscoverable', () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const record = {
    discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    pid: process.pid,
    hostname: hostname(),
    port: 24819,
    url: 'http://127.0.0.1:24819',
    startedAt: new Date().toISOString(),
    host: 'app',
    tokenPath: paths.tokenPath,
    controlSocket: paths.controlSocketPath,
  };
  writeFileSync(paths.discoveryPath, JSON.stringify(record), { mode: 0o600 });
  expect(readGatewayDiscovery(paths)?.url).toBe(record.url);
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      ...record,
      startedAt: '1970-01-01T00:00:00.000Z',
    }),
  );
  expect(readGatewayDiscovery(paths)).toBeNull();
  const exited = spawnSync(process.execPath, ['-e', ''], {
    env: { SystemRoot: process.env.SystemRoot },
    windowsHide: true,
  });
  expect(exited.status).toBe(0);
  writeFileSync(paths.discoveryPath, JSON.stringify({ ...record, pid: exited.pid }));
  expect(readGatewayDiscovery(paths)).toBeNull();
  expect(inspectGatewayDiscovery(paths)).toEqual({ kind: 'none' });
});

describe.runIf(posix)('discovery file trust', () => {
  const record = (paths: ReturnType<typeof backgroundHostPaths>, overrides = {}) => ({
    discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    pid: process.pid,
    port: 24819,
    url: 'http://127.0.0.1:24819',
    startedAt: new Date().toISOString(),
    host: 'app',
    tokenPath: paths.tokenPath,
    controlSocket: paths.controlSocketPath,
    channel: 'cloud',
    ...overrides,
  });

  function write(paths: ReturnType<typeof backgroundHostPaths>, body: unknown, mode = 0o600) {
    ensurePrivateRunDir(paths);
    writeFileSync(paths.discoveryPath, typeof body === 'string' ? body : JSON.stringify(body), {
      mode,
    });
    chmodSync(paths.discoveryPath, mode);
  }

  test('a private, well-formed loopback record is trusted', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    write(paths, record(paths));
    expect(readGatewayDiscovery(paths)).toMatchObject({ port: 24819, host: 'app' });
  });

  test.each([
    ['a missing file', null],
    ['malformed JSON', '{not json'],
    ['a non-loopback URL', { url: 'http://10.0.0.5:24819' }],
    ['a URL whose port disagrees with the record', { url: 'http://127.0.0.1:9999' }],
    ['a token path outside this channel', { tokenPath: '/tmp/elsewhere.token' }],
    ['an unknown host kind', { host: 'browser' }],
    ['a record without a format version', { discoveryVersion: undefined }],
    ['an older format version', { discoveryVersion: 0 }],
  ])('%s is not trusted', (_label, overrides) => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    if (overrides === null) ensurePrivateRunDir(paths);
    else if (typeof overrides === 'string') write(paths, overrides);
    else write(paths, record(paths, overrides));
    expect(readGatewayDiscovery(paths)).toBeNull();
  });

  test('a newer format written by a live host reads as too new, not as no host', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const newer = GATEWAY_DISCOVERY_VERSION + 1;
    write(paths, { discoveryVersion: newer, pid: process.pid, shape: 'unknown' });
    expect(inspectGatewayDiscovery(paths)).toEqual({
      kind: 'too-new',
      version: newer,
      pid: process.pid,
    });
    expect(readGatewayDiscovery(paths)).toBeNull();
  });

  test('a newer format left by a dead host reads as no host', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    write(paths, { discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: 2 ** 22 + 1 });
    expect(inspectGatewayDiscovery(paths)).toEqual({ kind: 'none' });
  });

  test('a current record reads as a host', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    write(paths, record(paths));
    expect(inspectGatewayDiscovery(paths)).toMatchObject({
      kind: 'host',
      discovery: { port: 24819 },
    });
  });

  test('a record readable by other users is not trusted', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    write(paths, record(paths), 0o644);
    expect(readGatewayDiscovery(paths)).toBeNull();
  });

  test('a run directory other users can write is not trusted', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    write(paths, record(paths));
    chmodSync(paths.runDir, 0o777);
    expect(readGatewayDiscovery(paths)).toBeNull();
  });

  test('a symlinked record is not trusted', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere);
    const target = join(elsewhere, 'gateway.lock');
    writeFileSync(target, JSON.stringify(record(paths)), { mode: 0o600 });
    symlinkSync(target, paths.discoveryPath);
    expect(readGatewayDiscovery(paths)).toBeNull();
  });
});

describe.runIf(posix)('client info', () => {
  test('it lives in the private run directory', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    expect(paths.clientInfoPath).toBe(
      join(home, '.openknowledge-cloud', 'run', 'client-info.json'),
    );
  });

  test('a launch request is read once, and only while it is fresh', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    expect(paths.launchRequestPath).toBe(
      join(home, '.openknowledge-cloud', 'run', 'launch-request.json'),
    );
    const at = new Date('2026-10-13T00:00:00.000Z');
    writeLaunchRequest(paths, { trigger: 'user', by: 'app' }, at);
    expect(statSync(paths.launchRequestPath).mode & 0o777).toBe(0o600);
    expect(readAndClearLaunchRequest(paths, at.getTime() + 1_000)).toEqual({
      trigger: 'user',
      requestedAt: at.toISOString(),
      by: 'app',
    });
    expect(readAndClearLaunchRequest(paths, at.getTime() + 1_000)).toBeNull();
    writeLaunchRequest(paths, { trigger: 'pipe' }, at);
    expect(
      readAndClearLaunchRequest(paths, at.getTime() + LAUNCH_REQUEST_MAX_AGE_MS + 1),
    ).toBeNull();
    expect(readAndClearLaunchRequest(paths, at.getTime())).toBeNull();
  });

  test('a client can see a fresh launch request without taking it from the host', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    const at = new Date('2026-10-13T00:00:00.000Z');
    expect(readLaunchRequest(paths, at.getTime())).toBeNull();
    writeLaunchRequest(paths, { trigger: 'login' }, at);
    expect(readLaunchRequest(paths, at.getTime() + 1_000)).toEqual({
      trigger: 'login',
      requestedAt: at.toISOString(),
    });
    expect(readLaunchRequest(paths, at.getTime() + LAUNCH_REQUEST_MAX_AGE_MS + 1)).toBeNull();
    expect(readAndClearLaunchRequest(paths, at.getTime() + 1_000)).toMatchObject({
      trigger: 'login',
    });
    expect(readLaunchRequest(paths, at.getTime() + 1_000)).toBeNull();
  });

  test('a launch request is fresh only when its time names a zone, so every client reads the same instant', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    const at = new Date('2026-10-13T00:00:00.000Z');
    const two = (value: number) => String(value).padStart(2, '0');
    const localWithoutZone = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
    const request = (requestedAt: string) =>
      writeFileSync(paths.launchRequestPath, JSON.stringify({ trigger: 'user', requestedAt }), {
        mode: 0o600,
      });
    request(localWithoutZone);
    expect(readLaunchRequest(paths, at.getTime() + 1_000)).toBeNull();
    expect(readAndClearLaunchRequest(paths, at.getTime() + 1_000)).toBeNull();
    for (const zoned of ['2026-10-13T02:00:00+02:00', '2026-10-13T00:00:00Z']) {
      request(zoned);
      expect(readLaunchRequest(paths, at.getTime() + 1_000), zoned).toEqual({
        trigger: 'user',
        requestedAt: zoned,
      });
    }
  });

  test('a malformed launch request is logged and cleared', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    writeFileSync(paths.launchRequestPath, '{"trigger":"reboot"}', { mode: 0o600 });
    const warnings: string[] = [];
    expect(
      readAndClearLaunchRequest(paths, Date.now(), (message) => warnings.push(message)),
    ).toBeNull();
    expect(warnings).toEqual([
      expect.stringContaining(`the launch request at ${paths.launchRequestPath} could not be read`),
    ]);
    expect(
      readAndClearLaunchRequest(paths, Date.now(), (message) => warnings.push(message)),
    ).toBeNull();
    expect(warnings).toHaveLength(1);
  });

  test('client info round-trips and keeps the file private', () => {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    expect(readClientInfo(paths)).toBeNull();
    writeClientInfo(paths, {
      localMcpUrl: 'http://127.0.0.1:24819/mcp',
      cloudOrigin: 'https://app.example',
    });
    expect(readClientInfo(paths)).toEqual({
      localMcpUrl: 'http://127.0.0.1:24819/mcp',
      cloudMcpUrl: 'https://app.example/mcp',
      cloudOrigin: 'https://app.example',
    });
    expect(statSync(paths.clientInfoPath).mode & 0o777).toBe(0o600);
  });
});

import type { spawn as NativeSpawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { idleShutdownToMs } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { LocalBrainImport, LocalFileSync } from '@inkeep/openknowledge-local-brain';
import {
  getLogger,
  lockServesV1BrainFamilies,
  readServerLock,
  recordSingleFileSessionSettled,
  stopProcessCommand,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { UnsafeBrainFolderError } from './brain-folder-location.ts';
import {
  type BootedStartServer,
  bootStartServer,
  deriveServerProcessTitle,
  EphemeralBrainDirNotThrowawayError,
  formatServerReuseNotice,
  formatShutdownNotice,
  isReapableEphemeralBrainDir,
  isServerLockCollision,
  OpenKnowledgeDirMissingError,
  openingOwnerPid,
  parseIdleShutdownFlag,
  parseOnlyModule,
  reapSingleFileSessionDir,
  removeUnusedSessionDir,
  resolveBundledReactShellDir,
  resolveServerReuse,
  resolveStartConsoleLevel,
  resolveStartShellDir,
  shouldOpenBrowser,
  startCommand,
  tryDescribeLockCollision,
  withIdleShutdownProcessExit,
} from './start.ts';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('formatShutdownNotice', () => {
  test('SIGINT includes the headline, the wait notice, and the force-quit hint', () => {
    const lines = formatShutdownNotice('SIGINT');
    expect(lines[0]).toContain('Stopping OpenKnowledge');
    expect(lines.some((l) => l.includes('few seconds'))).toBe(true);
    expect(lines.some((l) => l.includes('force quit'))).toBe(true);
  });

  test('SIGTERM omits the force-quit hint (no interactive second-press path)', () => {
    const lines = formatShutdownNotice('SIGTERM');
    expect(lines[0]).toContain('Stopping OpenKnowledge');
    expect(lines.some((l) => l.includes('few seconds'))).toBe(true);
    expect(lines.some((l) => l.includes('force quit'))).toBe(false);
  });
});

describe('resolveStartConsoleLevel', () => {
  test('returns "warn" when no level is pinned (quiet terminal by default)', () => {
    expect(resolveStartConsoleLevel({})).toBe('warn');
  });

  test('returns null (leave env untouched) when LOG_LEVEL is set', () => {
    expect(resolveStartConsoleLevel({ LOG_LEVEL: 'info' })).toBeNull();
    expect(resolveStartConsoleLevel({ LOG_LEVEL: 'debug' })).toBeNull();
  });

  test('returns null when OK_CONSOLE_LEVEL is already set', () => {
    expect(resolveStartConsoleLevel({ OK_CONSOLE_LEVEL: 'info' })).toBeNull();
  });
});

describe('deriveServerProcessTitle', () => {
  test('returns "openknowledge-server <basename>" for a typical brain path', () => {
    expect(deriveServerProcessTitle('/Users/alice/projects/my-notes')).toBe(
      'openknowledge-server my-notes',
    );
  });

  test('strips non-printable bytes from the brain name', () => {
    expect(deriveServerProcessTitle('/path/to/bad\x07name\x7F')).toBe(
      'openknowledge-server badname',
    );
  });

  test('falls back to "unknown" when basename is empty or all non-printable', () => {
    expect(deriveServerProcessTitle('/')).toBe('openknowledge-server unknown');
    expect(deriveServerProcessTitle('/path/to/\x00\x01\x02')).toBe('openknowledge-server unknown');
  });

  test('truncates long brain names to keep ps lines readable', () => {
    const longName = 'a'.repeat(200);
    const result = deriveServerProcessTitle(`/parent/${longName}`);
    expect(result.length).toBeLessThanOrEqual(85);
    expect(result.startsWith('openknowledge-server ')).toBe(true);
    expect(result.length).toBe(21 + 64);
  });

  test('trims leading/trailing whitespace from the brain name', () => {
    expect(deriveServerProcessTitle('/parent/   leading-trailing   ')).toBe(
      'openknowledge-server leading-trailing',
    );
  });

  test('preserves typical kebab-case, snake_case, and dotted names', () => {
    expect(deriveServerProcessTitle('/x/my-project')).toBe('openknowledge-server my-project');
    expect(deriveServerProcessTitle('/x/my_project')).toBe('openknowledge-server my_project');
    expect(deriveServerProcessTitle('/x/v1.2.3')).toBe('openknowledge-server v1.2.3');
  });
});

const TEST_HOST = '127.0.0.1';

function fetchText(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolveFetch, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolveFetch({ status: res.statusCode ?? 0, body, headers: res.headers });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function postJson(
  port: number,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: string }> {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8');
  return new Promise((resolveFetch, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': encoded.length },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          resolveFetch({ status: res.statusCode ?? 0, body });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(encoded);
  });
}

describe('withIdleShutdownProcessExit (idle-path zombie prevention)', () => {
  test('exits 0 after the handler completes, logging an open-handle summary', async () => {
    const order: string[] = [];
    const logged: object[] = [];
    let exitCode: number | undefined;
    const wrapped = withIdleShutdownProcessExit(
      async () => {
        order.push('handler');
      },
      {
        log: {
          info: (obj) => {
            logged.push(obj);
          },
          error: () => {},
        },
        exit: (code) => {
          order.push('exit');
          exitCode = code;
        },
        getActiveHandles: () => [new (class Socket {})(), new (class Socket {})(), null],
      },
    );
    await wrapped();
    expect(order).toEqual(['handler', 'exit']);
    expect(exitCode).toBe(0);
    const event = logged.find((o) => (o as { event?: string }).event === 'idle-shutdown-exit') as
      | { openHandles: Record<string, number> }
      | undefined;
    expect(event).toBeDefined();
    expect(event?.openHandles.Socket).toBe(2);
  });

  test('reports handlesAvailable: false when the runtime cannot enumerate handles (Bun)', async () => {
    const logged: object[] = [];
    let exitCode: number | undefined;
    const wrapped = withIdleShutdownProcessExit(async () => {}, {
      log: {
        info: (obj) => {
          logged.push(obj);
        },
        error: () => {},
      },
      exit: (code) => {
        exitCode = code;
      },
      getActiveHandles: () => null,
    });
    await wrapped();
    expect(exitCode).toBe(0);
    const event = logged.find((o) => (o as { event?: string }).event === 'idle-shutdown-exit') as
      | { openHandles: Record<string, number>; handlesAvailable: boolean }
      | undefined;
    expect(event?.handlesAvailable).toBe(false);
    expect(event?.openHandles).toEqual({});
  });

  test('exits 1 when the handler throws — a failed teardown must not zombify', async () => {
    let exitCode: number | undefined;
    const wrapped = withIdleShutdownProcessExit(
      async () => {
        throw new Error('destroy blew up');
      },
      {
        exit: (code) => {
          exitCode = code;
        },
        getActiveHandles: () => [],
      },
    );
    await wrapped();
    expect(exitCode).toBe(1);
  });
});

describe('isServerLockCollision (D1/C3 gate)', () => {
  test('same-brain authority refusal is reusable before its discovery record appears', async () => {
    const mod = await import('@inkeep/openknowledge-server');
    const fixture = mkdtempSync(join(tmpdir(), 'ok-reuse-authority-'));
    const cwd = join(fixture, 'project');
    const other = join(fixture, 'other-project');
    const alias = join(fixture, 'alias');
    mkdirSync(cwd);
    mkdirSync(other);
    symlinkSync(cwd, alias, 'junction');
    const err = new mod.ServerAuthorityCollisionError({
      projectDir: realpathSync.native(cwd),
      scope: { kind: 'tree', path: cwd, excluded: [] },
      pid: process.pid,
      serverInstanceId: 'starting-holder',
    });
    try {
      expect(isServerLockCollision(err, mod, cwd)).toBe(true);
      expect(isServerLockCollision(err, mod, alias)).toBe(true);
      expect(isServerLockCollision(err, mod, other)).toBe(false);
      const preview = new mod.ServerAuthorityCollisionError({
        ...err.existing,
        scope: { kind: 'file', path: join(cwd, 'note.md') },
      });
      expect(isServerLockCollision(preview, mod, cwd)).toBe(false);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
  test('an unverified collision is never waited on; a verified holder only at this folder', async () => {
    const mod = await import('@inkeep/openknowledge-server');
    const fixture = mkdtempSync(join(tmpdir(), 'ok-opening-owner-'));
    const cwd = join(fixture, 'project');
    const other = join(fixture, 'other-project');
    mkdirSync(cwd);
    mkdirSync(other);
    const holder = {
      projectDir: realpathSync.native(cwd),
      scope: { kind: 'tree' as const, path: cwd, excluded: [] },
      pid: process.pid,
      serverInstanceId: 'starting-holder',
    };
    const leaseError = Object.assign(new Error('lease unreadable'), {
      leasePath: join(fixture, 'lease.sqlite'),
      kind: 'unavailable' as const,
      cause: new Error('EACCES'),
    });
    try {
      const mismatch = new mod.ServerAuthorityCollisionError(holder, undefined, {
        kind: 'protocol-mismatch',
        protocol: 'future-protocol',
      });
      expect(mismatch.verifiedLease).toBe(false);
      expect(openingOwnerPid(mismatch, mod, cwd)).toBeUndefined();
      const unreadable = new mod.ServerAuthorityCollisionError(holder, undefined, {
        kind: 'failed',
        error: leaseError,
      } as never);
      expect(unreadable.verifiedLease).toBe(false);
      expect(openingOwnerPid(unreadable, mod, cwd)).toBeUndefined();
      const verified = new mod.ServerAuthorityCollisionError(holder);
      expect(openingOwnerPid(verified, mod, cwd)).toBe(process.pid);
      expect(openingOwnerPid(verified, mod, other)).toBeUndefined();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
  class FakeServerLockErr extends Error {}
  const fakeModule = {
    ServerLockCollisionError: FakeServerLockErr,
  } as unknown as typeof import('@inkeep/openknowledge-server');

  test('true for a ServerLockCollisionError instance', () => {
    expect(isServerLockCollision(new FakeServerLockErr('held'), fakeModule, tmpdir())).toBe(true);
  });
  test('false for any other error', () => {
    expect(isServerLockCollision(new Error('boom'), fakeModule, tmpdir())).toBe(false);
    expect(isServerLockCollision('not-an-error', fakeModule, tmpdir())).toBe(false);
  });
  test('false (never throws) when the module lacks the class export', () => {
    const empty = {} as unknown as typeof import('@inkeep/openknowledge-server');
    expect(isServerLockCollision(new Error('boom'), empty, tmpdir())).toBe(false);
  });
});

describe('bootStartServer (integration)', () => {
  let tmpDir: string;
  let booted: BootedStartServer | null = null;
  let originalHome: string | undefined;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-start-boot-'));
    const okDir = resolve(tmpDir, '.openknowledge');
    mkdirSync(okDir, { recursive: true });
    writeFileSync(resolve(okDir, 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(okDir, '.gitignore'), '', 'utf-8');
    originalHome = process.env.HOME;
    process.env.HOME = tmpDir;
    booted = null;
  });

  afterEach(async () => {
    if (booted) {
      try {
        await booted.destroy();
      } catch {}
      booted = null;
    }
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  test('GET / without a web UI is a 404 that serves no shell', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    const res = await fetchText(booted.port, '/');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('<html');
  });

  test('idleThresholdMs: null (--idle-shutdown off) threads through and boots (not the 30-min default)', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      idleThresholdMs: null,
    });
    expect(booted.port).toBeGreaterThan(0);
    await booted.ready;
  });

  test('GET /assets/anything without a web UI is also a 404 (no static fallthrough)', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    const res = await fetchText(booted.port, '/assets/main-abcdef.js');
    expect(res.status).toBe(404);
    expect(res.body).not.toContain('<html');
  });

  test('a server whose folder is moved away closes and then exits with the folder-gone status', async () => {
    const folder = resolve(tmpDir, 'notes');
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
    const exited = Promise.withResolvers<{ code: number; listening: boolean }>();
    const started = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: folder,
      host: TEST_HOST,
      skipAutoInit: true,
      exit: (code) => exited.resolve({ code, listening: started.httpServer.listening }),
    });
    booted = started;
    await started.opening;

    renameSync(folder, `${folder}-moved`);
    await started.settleProjection(10_000);

    expect(await exited.promise).toEqual({ code: 66, listening: false });
  });

  test('a start that fails for another reason after its folder went logs that failure before it exits with the folder-gone status', async () => {
    const folder = resolve(tmpDir, 'notes');
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
    const first = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: folder,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    await first.opening;
    await first.destroy();

    const cleanupFailure = new Error('the file sync did not close');
    const start = LocalFileSync.prototype.start;
    const close = LocalFileSync.prototype.close;
    const spies = [
      vi.spyOn(LocalFileSync.prototype, 'start').mockImplementationOnce(async function (
        this: LocalFileSync,
        ...args: Parameters<LocalFileSync['start']>
      ) {
        renameSync(folder, `${folder}-moved`);
        return start.apply(this, args);
      }),
      vi.spyOn(LocalFileSync.prototype, 'close').mockImplementationOnce(async function (
        this: LocalFileSync,
        ...args: Parameters<LocalFileSync['close']>
      ) {
        await close.apply(this, args);
        throw cleanupFailure;
      }),
    ];
    onTestFinished(() => {
      for (const spy of spies) spy.mockRestore();
    });
    const errors: unknown[] = [];
    const log = {
      warn: () => {},
      debug: () => {},
      info: () => {},
      error: (ctx: unknown) => errors.push(ctx),
      child: () => log,
    };
    const exits: { code: number; failureLogged: boolean }[] = [];

    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: folder,
        host: TEST_HOST,
        skipAutoInit: true,
        log: log as unknown as NonNullable<Parameters<typeof bootStartServer>[0]['log']>,
        exit: (code) =>
          exits.push({
            code,
            failureLogged: errors.some(
              (ctx) => (ctx as { err?: unknown } | undefined)?.err === cleanupFailure,
            ),
          }),
      }),
    ).rejects.toBe(cleanupFailure);

    expect(exits).toEqual([{ code: 66, failureLogged: true }]);
  });

  test('a server whose folder is moved away while it reopens exits with the folder-gone status only after its startup cleanup', async () => {
    const folder = resolve(tmpDir, 'notes');
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
    const first = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: folder,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    await first.opening;
    await first.destroy();

    const start = LocalFileSync.prototype.start;
    const close = LocalFileSync.prototype.close;
    let fileSyncClosed = false;
    const spies = [
      vi.spyOn(LocalFileSync.prototype, 'start').mockImplementationOnce(async function (
        this: LocalFileSync,
        ...args: Parameters<LocalFileSync['start']>
      ) {
        renameSync(folder, `${folder}-moved`);
        return start.apply(this, args);
      }),
      vi.spyOn(LocalFileSync.prototype, 'close').mockImplementation(async function (
        this: LocalFileSync,
        ...args: Parameters<LocalFileSync['close']>
      ) {
        await close.apply(this, args);
        fileSyncClosed = true;
      }),
    ];
    onTestFinished(() => {
      for (const spy of spies) spy.mockRestore();
    });
    const exits: { code: number; fileSyncClosed: boolean }[] = [];

    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: folder,
        host: TEST_HOST,
        skipAutoInit: true,
        exit: (code) => exits.push({ code, fileSyncClosed }),
      }),
    ).rejects.toMatchObject({ reason: 'missing' });

    expect(exits).toEqual([{ code: 66, fileSyncClosed: true }]);
  });

  test('a server whose folder is moved away while its first import copies the pages exits with the folder-gone status', async () => {
    const folder = resolve(tmpDir, 'notes');
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(folder, 'note.md'), '# Note\n', 'utf-8');
    const stage = LocalBrainImport.prototype.stage;
    const copyAfterTheFolderGoes = vi
      .spyOn(LocalBrainImport.prototype, 'stage')
      .mockImplementationOnce(async function (
        this: LocalBrainImport,
        ...args: Parameters<LocalBrainImport['stage']>
      ) {
        renameSync(folder, `${folder}-moved`);
        return stage.apply(this, args);
      });
    onTestFinished(() => copyAfterTheFolderGoes.mockRestore());
    const exits: number[] = [];

    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: folder,
        host: TEST_HOST,
        skipAutoInit: true,
        exit: (code) => exits.push(code),
      }),
    ).rejects.toMatchObject({ name: 'BrainFolderGoneError', reason: 'missing' });

    expect(copyAfterTheFolderGoes).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([66]);
  });

  test('GET a /v1 document read is answered by the brain API (not the SPA pointer)', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    await booted.ready;

    const res = await fetchText(
      booted.port,
      '/v1/brains/local/documents/content?path=integration-test-doc.md',
      { 'openknowledge-connection-type': 'cli' },
    );
    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'document' },
    });
  });

  test('GET /api/nonexistent-route returns the API-route-not-found 404 (not the SPA pointer)', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    await booted.ready;

    const res = await fetchText(booted.port, '/api/totally-nonexistent-xyz');
    expect(res.status).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.type).toBe('urn:openknowledge:error:not-found');
    expect(body.title).toBe('API endpoint not found.');
    expect(body.status).toBe(404);
    expect(body).not.toHaveProperty('instance');
  });

  test('destroy() is idempotent — second call is a no-op', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    await booted.destroy();
    await expect(booted.destroy()).resolves.toBeUndefined();
    booted = null;
  });

  test('a folder start without a port reuses the port the folder last listened on, or a new one when it is taken', async () => {
    const start = () =>
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
      });
    const first = await start();
    const firstPort = first.port;
    await first.destroy();

    booted = await start();
    expect(booted.port).toBe(firstPort);
    await booted.destroy();
    booted = null;

    const blocker = createNetServer();
    blocker.listen(firstPort, '127.0.0.1');
    await once(blocker, 'listening');
    try {
      booted = await start();
      expect(booted.port).not.toBe(firstPort);
      expect((await fetchText(booted.port, '/v1/brains/local/bootstrap')).status).toBe(200);
    } finally {
      blocker.close();
      await once(blocker, 'close');
    }
    const moved = booted.port;
    await booted.destroy();

    booted = await start();
    expect(booted.port).toBe(moved);
  }, 120_000);

  test('a folder start whose last port is taken while the folder opens listens on a new port without opening again', async () => {
    const blocker = createNetServer();
    blocker.listen(0, '127.0.0.1');
    await once(blocker, 'listening');
    const address = blocker.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
    const recordedPort = address.port;
    blocker.close();
    await once(blocker, 'close');
    mkdirSync(resolve(tmpDir, '.openknowledge', 'local'), { recursive: true });
    writeFileSync(resolve(tmpDir, '.openknowledge', 'local', 'last-port'), `${recordedPort}\n`);
    writeFileSync(resolve(tmpDir, 'note.md'), '# Note\n', 'utf-8');
    const stage = LocalBrainImport.prototype.stage;
    const takePortDuringImport = vi
      .spyOn(LocalBrainImport.prototype, 'stage')
      .mockImplementationOnce(async function (
        this: LocalBrainImport,
        ...args: Parameters<LocalBrainImport['stage']>
      ) {
        blocker.listen(recordedPort, '127.0.0.1');
        await once(blocker, 'listening');
        return stage.apply(this, args);
      });
    onTestFinished(() => takePortDuringImport.mockRestore());
    const consoleError = vi.spyOn(console, 'error');
    onTestFinished(() => consoleError.mockRestore());
    const shellInfo = vi.spyOn(getLogger('node-brain-shell'), 'info');
    onTestFinished(() => shellInfo.mockRestore());
    const start = () =>
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
      });
    try {
      booted = await start();
      expect(takePortDuringImport).toHaveBeenCalledTimes(1);
      expect(consoleError).not.toHaveBeenCalled();
      expect(shellInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'server-port-unavailable',
          port: recordedPort,
          err: expect.objectContaining({ code: 'EADDRINUSE' }),
        }),
        expect.any(String),
      );
      expect(booted.port).not.toBe(recordedPort);
      expect((await fetchText(booted.port, '/v1/brains/local/bootstrap')).status).toBe(200);
    } finally {
      if (blocker.listening) {
        blocker.close();
        await once(blocker, 'close');
      }
    }
    const moved = booted.port;
    await booted.destroy();

    booted = await start();
    expect(booted.port).toBe(moved);
  }, 120_000);

  test.skipIf(process.platform === 'win32')(
    'a folder start replaces a symbolic link planted at its last-port record instead of following it',
    async () => {
      const outside = await mkdtemp(resolve(tmpdir(), 'ok-start-link-target-'));
      onTestFinished(() => rm(outside, { recursive: true, force: true }));
      const probe = createNetServer();
      probe.listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const address = probe.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
      probe.close();
      await once(probe, 'close');
      const linkedPort = `${address.port}\n`;
      const target = join(outside, 'profile');
      writeFileSync(target, linkedPort);
      const record = resolve(tmpDir, '.openknowledge', 'local', 'last-port');
      mkdirSync(dirname(record), { recursive: true });
      symlinkSync(target, record);

      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
      });

      expect((await fetchText(booted.port, '/v1/brains/local/bootstrap')).status).toBe(200);
      expect(booted.port).not.toBe(address.port);
      expect(readFileSync(target, 'utf-8')).toBe(linkedPort);
      expect(lstatSync(record).isFile()).toBe(true);
      expect(readFileSync(record, 'utf-8')).toBe(`${booted.port}\n`);
    },
    120_000,
  );

  test('booted.port reflects the kernel-assigned port (server.port=0)', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    expect(booted.port).toBeGreaterThan(0);
    expect(booted.port).toBeLessThan(65536);
  });

  test('D-034: /collab/keepalive accepts a bare WS upgrade without routing to Hocuspocus', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });

    const ws = new WebSocket(`ws://127.0.0.1:${booted.port}/collab/keepalive?pid=${process.pid}`);
    try {
      await new Promise<void>((done, fail) => {
        const onOpen = () => {
          ws.removeEventListener('error', onError);
          done();
        };
        const onError = () => {
          ws.removeEventListener('open', onOpen);
          fail(new Error('keepalive WS did not open'));
        };
        ws.addEventListener('open', onOpen, { once: true });
        ws.addEventListener('error', onError, { once: true });
      });
      expect(ws.readyState).toBe(1);

      await wait(100);
      expect(ws.readyState).toBe(1);
    } finally {
      ws.close();
    }
  });

  test('invokes repairMcpConfigsFn with the brain cwd before bootServer', async () => {
    const captured: { brainDir: string }[] = [];
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      repairMcpConfigsFn: (opts) => {
        captured.push(opts as { brainDir: string });
        return { outcomes: [], repairedCount: 0 };
      },
    });
    expect(captured).toHaveLength(1);
    expect(captured[0].brainDir).toBe(tmpDir);
  });

  test('warns about a sweep that detected a tamper it could not heal', async () => {
    const warned: unknown[] = [];
    const debugged: unknown[] = [];
    const log = {
      warn: (ctx: unknown) => warned.push(ctx),
      debug: (ctx: unknown) => debugged.push(ctx),
      info: () => {},
      error: () => {},
      child: () => log,
    };
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      log: log as unknown as NonNullable<Parameters<typeof bootStartServer>[0]['log']>,
      repairMcpConfigsFn: (opts) => {
        opts.logger?.({ event: 'mcp-config-repair-prune-unchanged', severity: 'warn' });
        opts.logger?.({ event: 'mcp-config-repair-declined', severity: 'warn' });
        opts.logger?.({ event: 'mcp-config-repair-pruned', severity: 'info' });
        opts.logger?.({ event: 'mcp-config-repair-something-new' });
        return {
          outcomes: [
            {
              scope: 'user',
              editorId: 'claude',
              configPath: '/home/x/.claude.json',
              outcome: 'prune-unchanged',
            },
            {
              scope: 'user',
              editorId: 'codex',
              configPath: '/home/x/.codex/config.toml',
              outcome: 'declined',
              reason: 'no-native-writer',
            },
            {
              scope: 'user',
              editorId: 'cursor',
              configPath: '/home/x/.cursor/mcp.json',
              outcome: 'canonical',
            },
            {
              scope: 'user',
              editorId: 'opencode',
              configPath: '/home/x/.config/opencode/opencode.json',
              outcome: 'deferred',
            },
          ],
          repairedCount: 0,
        };
      },
    });
    const warnedEvents = warned
      .map((ctx) => (ctx as { event?: { event?: string } }).event?.event)
      .filter((name): name is string => typeof name === 'string');
    expect(warnedEvents).toEqual([
      'mcp-config-repair-prune-unchanged',
      'mcp-config-repair-declined',
      'mcp-config-repair-something-new',
    ]);
    expect(
      debugged.some(
        (ctx) =>
          (ctx as { event?: { event?: string } }).event?.event === 'mcp-config-repair-pruned',
      ),
    ).toBe(true);
    const unhealed = warned
      .map((ctx) => (ctx as { unhealed?: unknown }).unhealed)
      .find((value) => Array.isArray(value));
    expect(unhealed).toEqual([
      {
        scope: 'user',
        editorId: 'claude',
        configPath: '/home/x/.claude.json',
        outcome: 'prune-unchanged',
      },
      {
        scope: 'user',
        editorId: 'codex',
        configPath: '/home/x/.codex/config.toml',
        outcome: 'declined',
        reason: 'no-native-writer',
      },
    ]);
  });

  test('continues booting even when repairMcpConfigsFn throws', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      repairMcpConfigsFn: () => {
        throw new Error('synthetic repair failure');
      },
    });
    expect(booted.port).toBeGreaterThan(0);
  });

  test('the AI-tool connections batch reaches the CLI writers and probes injected at boot', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });

    const satisfierId = 'claude/mcp/project/config-entry';
    const res = await postJson(booted.port, '/v1/local/agents/apply-integrations', {
      intents: [{ satisfierId, desired: 'present' }],
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as {
      actions: { satisfierId: string; action: string; errorId: string | null }[];
      snapshot: { probes: { satisfiers: Record<string, { state: string }> } };
    };
    const step = body.actions.find((action) => action.satisfierId === satisfierId);
    expect(step?.action).toBe('written');
    expect(step?.errorId).toBeNull();
    expect(existsSync(resolve(tmpDir, '.mcp.json'))).toBe(true);
    expect(body.snapshot.probes.satisfiers[satisfierId]?.state).toBe('satisfied');
  });

  test('invokes repairLaunchJsonFn with the brain cwd before bootServer', async () => {
    const captured: { brainDir: string }[] = [];
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      repairLaunchJsonFn: (opts) => {
        captured.push(opts as { brainDir: string });
      },
    });
    expect(captured).toHaveLength(1);
    expect(captured[0].brainDir).toBe(tmpDir);
  });

  test('the real launch.json sweep logs a removal as routine, not as a problem', async () => {
    const warned: unknown[] = [];
    const debugged: unknown[] = [];
    const log = {
      warn: (ctx: unknown) => warned.push(ctx),
      debug: (ctx: unknown) => debugged.push(ctx),
      info: () => {},
      error: () => {},
      child: () => log,
    };
    mkdirSync(join(tmpDir, '.claude'), { recursive: true });
    writeFileSync(
      join(tmpDir, '.claude', 'launch.json'),
      JSON.stringify(
        {
          configurations: [
            {
              name: 'open-knowledge-ui',
              runtimeExecutable: '/bin/sh',
              runtimeArgs: ['-l', '-c', '# ok-ui-v1\nexit 0'],
            },
          ],
        },
        null,
        2,
      ),
    );
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      log: log as unknown as NonNullable<Parameters<typeof bootStartServer>[0]['log']>,
      repairMcpConfigsFn: () => ({ outcomes: [], repairedCount: 0 }),
    });
    const eventNames = (list: unknown[]) =>
      list
        .map((ctx) => (ctx as { event?: { event?: string } }).event?.event)
        .filter((name): name is string => typeof name === 'string');
    expect(eventNames(debugged)).toContain('launch-json-repair-removed');
    expect(eventNames(warned)).not.toContain('launch-json-repair-removed');
    expect(
      JSON.parse(readFileSync(join(tmpDir, '.claude', 'launch.json'), 'utf-8')).configurations,
    ).toEqual([]);
  });

  test('continues booting even when repairLaunchJsonFn throws', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      repairLaunchJsonFn: () => {
        throw new Error('synthetic launch-json repair failure');
      },
    });
    expect(booted.port).toBeGreaterThan(0);
  });

  test('writes no SKILL.md anywhere on boot', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-start-home-'));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
      });
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      const wrote: string[] = [];
      const walk = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name === 'SKILL.md') wrote.push(relative(home, p));
        }
      };
      walk(home);
      expect(wrote).toEqual([]);
      expect(existsSync(join(tmpDir, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(
        false,
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('AC-C4: OPENKNOWLEDGE_RECLAIM_DISABLE=1 forwards reclaimDisableEnv to both sweep fns', async () => {
    const prevEnv = process.env.OPENKNOWLEDGE_RECLAIM_DISABLE;
    process.env.OPENKNOWLEDGE_RECLAIM_DISABLE = '1';
    const mcpCaptures: Array<{ reclaimDisableEnv: string | null }> = [];
    const launchCaptures: Array<{ reclaimDisableEnv: string | null }> = [];
    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        repairMcpConfigsFn: (opts) => {
          mcpCaptures.push(opts as { reclaimDisableEnv: string | null });
        },
        repairLaunchJsonFn: (opts) => {
          launchCaptures.push(opts as { reclaimDisableEnv: string | null });
        },
      });
    } finally {
      if (prevEnv === undefined) delete process.env.OPENKNOWLEDGE_RECLAIM_DISABLE;
      else process.env.OPENKNOWLEDGE_RECLAIM_DISABLE = prevEnv;
    }

    expect(mcpCaptures[0]?.reclaimDisableEnv).toBe('1');
    expect(launchCaptures[0]?.reclaimDisableEnv).toBe('1');
  });

  test('default (no OPENKNOWLEDGE_RECLAIM_DISABLE) forwards reclaimDisableEnv=null to both sweeps', async () => {
    const prevEnv = process.env.OPENKNOWLEDGE_RECLAIM_DISABLE;
    delete process.env.OPENKNOWLEDGE_RECLAIM_DISABLE;
    const captured: Array<{ reclaimDisableEnv: string | null }> = [];
    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        repairMcpConfigsFn: (opts) => {
          captured.push(opts as { reclaimDisableEnv: string | null });
        },
        repairLaunchJsonFn: (opts) => {
          captured.push(opts as { reclaimDisableEnv: string | null });
        },
      });
    } finally {
      if (prevEnv !== undefined) process.env.OPENKNOWLEDGE_RECLAIM_DISABLE = prevEnv;
    }
    expect(captured).toHaveLength(2);
    for (const c of captured) expect(c.reclaimDisableEnv).toBeNull();
  });

  test('default — content assets are served from the server origin', async () => {
    const assetBytes = `fake-png-bytes-${Math.random()}`;
    mkdirSync(join(tmpDir, 'specs', 'nested'), { recursive: true });
    writeFileSync(join(tmpDir, 'specs', 'nested', 'mockup.png'), assetBytes, 'utf-8');

    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });

    const res = await fetchText(booted.port, '/specs/nested/mockup.png');
    expect(res.status).toBe(200);
    expect(res.body).toBe(assetBytes);
    const disposition = res.headers['content-disposition'];
    expect(typeof disposition === 'string' ? disposition : '').toContain('inline');
  });

  test('a development page origin is admitted only by the server started with it', async () => {
    const devPageOrigin = 'http://localhost:5173';
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      devPageOrigin,
    });
    const admitted = await fetchText(booted.port, '/v1/local/metrics/reconciliation', {
      Origin: devPageOrigin,
    });
    expect(admitted.status).toBe(200);
    expect(admitted.headers['access-control-allow-origin']).toBe(devPageOrigin);
    const otherPort = await fetchText(booted.port, '/v1/local/metrics/reconciliation', {
      Origin: 'http://localhost:5174',
    });
    expect(otherPort.status).toBe(403);
  });

  test('without a development page origin the server refuses a page on another port', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
    });
    const res = await fetchText(booted.port, '/v1/local/metrics/reconciliation', {
      Origin: 'http://localhost:5173',
    });
    expect(res.status).toBe(403);
  });

  test('reactShellDistDir — server serves the shell on /', async () => {
    const shellDir = await mkdtemp(resolve(tmpdir(), 'ok-start-shell-'));
    const shellHtml = '<!doctype html><html><body>react-shell-test-sentinel</body></html>';
    writeFileSync(join(shellDir, 'index.html'), shellHtml, 'utf-8');

    const spawnCalls: Array<{ cmd: string }> = [];
    const fakeSpawn: typeof NativeSpawn = ((cmd: string) => {
      spawnCalls.push({ cmd });
      return {
        unref: () => {},
        on: () => {},
        kill: () => {},
      } as unknown as ReturnType<typeof NativeSpawn>;
    }) as never;

    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        spawn: fakeSpawn,
        reactShellDistDir: shellDir,
      });

      const rootRes = await fetchText(booted.port, '/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.body).toContain('react-shell-test-sentinel');

      const deepRes = await fetchText(booted.port, '/some/deep/route');
      expect(deepRes.status).toBe(200);
      expect(deepRes.body).toContain('react-shell-test-sentinel');

      expect(spawnCalls.length).toBe(0);

      const apiRes = await fetchText(booted.port, '/api/totally-nonexistent-xyz');
      expect(apiRes.status).toBe(404);
      const apiBody = JSON.parse(apiRes.body);
      expect(apiBody.title).toBe('API endpoint not found.');
    } finally {
      await rm(shellDir, { recursive: true, force: true });
    }
  });

  test('content assets and --react-shell-dist-dir compose additively', async () => {
    writeFileSync(join(tmpDir, 'fixture-image.png'), 'fake-png-bytes', 'utf-8');
    const shellDir = await mkdtemp(resolve(tmpdir(), 'ok-start-shell-both-'));
    writeFileSync(
      join(shellDir, 'index.html'),
      '<!doctype html><html><body>compose-test-sentinel</body></html>',
      'utf-8',
    );

    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        reactShellDistDir: shellDir,
      });

      const assetRes = await fetchText(booted.port, '/fixture-image.png');
      expect(assetRes.status).toBe(200);
      expect(assetRes.body).toBe('fake-png-bytes');

      const rootRes = await fetchText(booted.port, '/');
      expect(rootRes.status).toBe(200);
      expect(rootRes.body).toContain('compose-test-sentinel');
    } finally {
      await rm(shellDir, { recursive: true, force: true });
    }
  });

  test('--single-file with no projectDir self-provisions a throwaway root — cwd is never consumed', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const sentinel = join(tmpDir, 'IMPORTANT.md');
    writeFileSync(sentinel, 'keep me', 'utf-8');
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        singleFile: join(looseDir, 'note.md'),
      });
      await booted.ready;

      const ephemeralRoot = dirname(dirname(booted.lockDir));
      expect(ephemeralRoot).not.toBe(tmpDir);
      expect(booted.lockDir.startsWith(tmpDir)).toBe(false);
      expect(basename(ephemeralRoot).startsWith('ok-ephemeral-')).toBe(true);
      expect(existsSync(join(ephemeralRoot, '.openknowledge', 'config.yml'))).toBe(true);

      await booted.destroy();
      booted = null;
      expect(existsSync(ephemeralRoot)).toBe(false);
      expect(existsSync(sentinel)).toBe(true);
      expect(existsSync(join(tmpDir, '.openknowledge', 'config.yml'))).toBe(true);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
    }
  });

  test('--single-file leaves the last-port record of the folder it starts in alone', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    onTestFinished(() => rm(looseDir, { recursive: true, force: true }));
    writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
    const blocker = createNetServer();
    blocker.listen(0, '127.0.0.1');
    await once(blocker, 'listening');
    onTestFinished(async () => {
      blocker.close();
      await once(blocker, 'close');
    });
    const address = blocker.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
    const record = resolve(tmpDir, '.openknowledge', 'local', 'last-port');
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, `${address.port}\n`);

    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: true,
      singleFile: join(looseDir, 'note.md'),
    });
    await booted.ready;
    await booted.destroy();
    booted = null;

    expect(readFileSync(record, 'utf-8')).toBe(`${address.port}\n`);
  });

  test('--single-file ephemeral teardown records the signal that stopped it', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        singleFile: join(looseDir, 'note.md'),
      });
      await booted.ready;
      const info = vi.spyOn(getLogger('node-brain-shell'), 'info');

      await booted.destroy('external-signal', { signal: 'SIGINT' });
      booted = null;
      const shutdownRecords = info.mock.calls.filter(([, message]) =>
        String(message).includes('shutdown initiated'),
      );
      info.mockRestore();
      expect(shutdownRecords).toEqual([
        [
          expect.objectContaining({ reason: 'external-signal', signal: 'SIGINT' }),
          '[server] shutdown initiated (external-signal)',
        ],
      ]);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
    }
  });

  test('--single-file with a provided empty --brain-dir seeds the synthesized config and boots', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const providedDir = await mkdtemp(resolve(tmpdir(), 'ok-ephemeral-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        singleFile: join(looseDir, 'note.md'),
        brainDir: providedDir,
      });
      await booted.ready;
      expect(existsSync(join(providedDir, '.openknowledge', 'config.yml'))).toBe(true);
      expect(existsSync(join(providedDir, '.openknowledge', '.gitignore'))).toBe(true);

      await booted.destroy();
      booted = null;
      expect(existsSync(providedDir)).toBe(true);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
      await rm(providedDir, { recursive: true, force: true });
    }
  });

  test('--single-file removes a provided --brain-dir it was handed ownership of', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const providedDir = await mkdtemp(resolve(tmpdir(), 'ok-ephemeral-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
        singleFile: join(looseDir, 'note.md'),
        brainDir: providedDir,
        ownsBrainDir: true,
      });
      await booted.ready;

      await booted.destroy();
      booted = null;
      expect(existsSync(providedDir)).toBe(false);
      expect(existsSync(join(looseDir, 'note.md'))).toBe(true);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
      await rm(providedDir, { recursive: true, force: true });
    }
  });

  test('--single-file leaves the folder of the file it opens as it found it', async () => {
    const looseDir = realpathSync(await mkdtemp(resolve(tmpdir(), 'ok-start-loose-')));
    const providedDir = await mkdtemp(resolve(tmpdir(), 'ok-ephemeral-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      writeFileSync(join(looseDir, 'other.md'), '# sibling\n', 'utf-8');
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: providedDir,
        host: TEST_HOST,
        port: 0,
        brainDir: providedDir,
        ownsBrainDir: true,
        singleFile: join(looseDir, 'note.md'),
      });
      await booted.ready;
      const read = await fetchText(booted.port, '/v1/brains/local/documents/content?path=note.md', {
        'openknowledge-connection-type': 'cli',
      });
      expect(read.status).toBe(200);
      expect(read.body).toContain('loose note');
      expect(readdirSync(looseDir).sort()).toEqual(['note.md', 'other.md']);

      await booted.destroy();
      booted = null;
      expect(readdirSync(looseDir).sort()).toEqual(['note.md', 'other.md']);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
      await rm(providedDir, { recursive: true, force: true });
    }
  });

  test('--single-file with an ordinary bare --brain-dir is refused, not seeded', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const ordinaryDir = await mkdtemp(resolve(tmpdir(), 'ok-start-ordinary-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      await expect(
        bootStartServer({
          diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
          cwd: tmpDir,
          host: TEST_HOST,
          skipAutoInit: true,
          singleFile: join(looseDir, 'note.md'),
          brainDir: ordinaryDir,
        }),
      ).rejects.toThrow(EphemeralBrainDirNotThrowawayError);
      expect(existsSync(join(ordinaryDir, '.openknowledge'))).toBe(false);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
      await rm(ordinaryDir, { recursive: true, force: true });
    }
  });

  test('--single-file with an initialized real brain as --brain-dir is refused untouched', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const realBrain = await mkdtemp(resolve(tmpdir(), 'ok-start-realproj-'));
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      mkdirSync(join(realBrain, '.openknowledge'), { recursive: true });
      writeFileSync(join(realBrain, '.openknowledge', 'config.yml'), '', 'utf-8');
      writeFileSync(join(realBrain, 'KEEP.md'), 'keep me', 'utf-8');
      await expect(
        bootStartServer({
          diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
          cwd: tmpDir,
          host: TEST_HOST,
          skipAutoInit: true,
          singleFile: join(looseDir, 'note.md'),
          brainDir: realBrain,
        }),
      ).rejects.toThrow(EphemeralBrainDirNotThrowawayError);
      expect(existsSync(join(realBrain, 'KEEP.md'))).toBe(true);
      expect(existsSync(join(realBrain, '.openknowledge', 'local'))).toBe(false);
    } finally {
      await rm(looseDir, { recursive: true, force: true });
      await rm(realBrain, { recursive: true, force: true });
    }
  });

  test('boot failure after self-provisioning reaps the freshly created ephemeral dir', async () => {
    const looseDir = await mkdtemp(resolve(tmpdir(), 'ok-start-loose-'));
    const privateTmp = await mkdtemp(resolve(tmpdir(), 'ok-start-privtmp-'));
    const prevTmpdirEnv = process.env.TMPDIR;
    const { createServer } = await import('node:http');
    const blocker = createServer(() => {});
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const addr = blocker.address();
    const blockedPort = typeof addr === 'object' && addr !== null ? addr.port : 0;
    try {
      writeFileSync(join(looseDir, 'note.md'), '# loose note\n', 'utf-8');
      process.env.TMPDIR = privateTmp;
      await expect(
        bootStartServer({
          diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
          cwd: tmpDir,
          host: TEST_HOST,
          skipAutoInit: true,
          singleFile: join(looseDir, 'note.md'),
          port: blockedPort,
        }),
      ).rejects.toThrow();
      expect(readdirSync(privateTmp).filter((n) => n.startsWith('ok-ephemeral-'))).toEqual([]);
    } finally {
      if (prevTmpdirEnv === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdirEnv;
      await new Promise<void>((r) => blocker.close(() => r()));
      await rm(looseDir, { recursive: true, force: true });
      await rm(privateTmp, { recursive: true, force: true });
    }
  });
});

describe('bootStartServer — no auto git-init from openknowledge start (US-004)', () => {
  let tmpDir: string;
  let booted: BootedStartServer | null = null;
  let originalHome: string | undefined;
  let homeDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-start-git-'));
    homeDir = await mkdtemp(resolve(tmpdir(), 'ok-start-git-home-'));
    const okDir = resolve(tmpDir, '.openknowledge');
    mkdirSync(okDir, { recursive: true });
    writeFileSync(resolve(okDir, 'config.yml'), '', 'utf-8');
    writeFileSync(resolve(okDir, '.gitignore'), '', 'utf-8');
    originalHome = process.env.HOME;
    process.env.HOME = homeDir;
    booted = null;
  });

  afterEach(async () => {
    if (booted) {
      try {
        await booted.destroy();
      } catch {}
      booted = null;
    }
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    await rm(tmpDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  test('fresh tmpdir (no .git/) → openknowledge start does NOT create .git/HEAD', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: tmpDir,
      host: TEST_HOST,
      skipAutoInit: false,
    });

    expect(existsSync(join(tmpDir, '.git/HEAD'))).toBe(false);
  });

  test('missing git binary does not prevent openknowledge start from booting', async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = '/nonexistent-path';
    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: false,
      });
      await booted.ready;
      expect(booted.port).toBeGreaterThan(0);
    } finally {
      process.env.PATH = originalPath;
    }
  });
});

describe('bootStartServer — starting a folder that is not yet a brain', () => {
  let home: string;
  let tmpDir: string;

  beforeEach(async () => {
    home = await mkdtemp(resolve(tmpdir(), 'ok-start-no-scaffold-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    tmpDir = join(home, 'notes');
    mkdirSync(tmpDir);
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test('fresh dir (no .openknowledge/) → bootStartServer throws OpenKnowledgeDirMissingError', async () => {
    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: false,
      }),
    ).rejects.toBeInstanceOf(OpenKnowledgeDirMissingError);
  });

  test('fresh dir (no .openknowledge/) → OpenKnowledgeDirMissingError message names brains create_local', async () => {
    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: false,
      }),
    ).rejects.toThrow('openknowledge brains create_local --op.source existing --op.folder .');

    expect(existsSync(join(tmpDir, '.openknowledge'))).toBe(false);
  });

  test('fresh dir (no .openknowledge/) → bootStartServer does not create config.yml', async () => {
    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: false,
      }),
    ).rejects.toBeInstanceOf(OpenKnowledgeDirMissingError);
    expect(existsSync(join(tmpDir, '.openknowledge', 'config.yml'))).toBe(false);
  });

  test('bare .openknowledge/ without config.yml is NOT a brain root — bootStartServer still throws', async () => {
    mkdirSync(join(tmpDir, '.openknowledge'), { recursive: true });
    await expect(
      bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: false,
      }),
    ).rejects.toBeInstanceOf(OpenKnowledgeDirMissingError);
    expect(existsSync(join(tmpDir, '.openknowledge', 'config.yml'))).toBe(false);
  });

  test.each(['stable', 'beta'] as const)(
    'fresh dir started by the %s background host auto-initializes while standalone start still throws',
    async (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const brainDir = join(tmpDir, `fresh-${channel}`);
      mkdirSync(brainDir, { recursive: true });
      try {
        await expect(
          bootStartServer({
            diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
            cwd: brainDir,
            host: TEST_HOST,
            skipAutoInit: false,
          }),
        ).rejects.toBeInstanceOf(OpenKnowledgeDirMissingError);
        expect(existsSync(join(brainDir, '.openknowledge', 'config.yml'))).toBe(false);

        let booted: BootedStartServer | null = null;
        try {
          booted = await bootStartServer({
            diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
            cwd: brainDir,
            host: TEST_HOST,
            skipAutoInit: false,
            startedByBackgroundProcess: true,
          });
          expect(existsSync(join(brainDir, '.openknowledge'))).toBe(false);
          expect(booted.lockDir).toContain(join('.openknowledge', 'folders'));
          expect(existsSync(join(booted.lockDir, 'server.lock'))).toBe(true);
        } finally {
          await booted?.destroy();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  test('skipAutoInit: true bypasses the CLI guard — server requires config.yml to be pre-seeded', async () => {
    const okDir = join(tmpDir, '.openknowledge');
    mkdirSync(okDir, { recursive: true });
    writeFileSync(join(okDir, 'config.yml'), '', 'utf-8');
    writeFileSync(join(okDir, '.gitignore'), '', 'utf-8');

    let booted: BootedStartServer | null = null;
    try {
      booted = await bootStartServer({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        cwd: tmpDir,
        host: TEST_HOST,
        skipAutoInit: true,
      });
      expect(booted.port).toBeGreaterThan(0);
    } finally {
      if (booted) await booted.destroy();
    }
  });
});

describe('startCommand — --mode flag wiring', () => {
  function quietCommand() {
    const cmd = startCommand();
    cmd.exitOverride();
    cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    return cmd;
  }

  test('--dev-page-origin is hidden from help', () => {
    expect(quietCommand().helpInformation()).not.toContain('--dev-page-origin');
  });

  test.each([
    'https://localhost:5173',
    'http://localhost',
    'http://[::1]:5173',
    'http://localhost:5173/',
    'http://localhost:5173/app',
    'http://user@localhost:5173',
    'http://example.com:5173',
    'http://127.0.0.2:5173',
    'ok-app://localhost',
    'file://',
    'not a url',
  ])('--dev-page-origin refuses %s', (value) => {
    expect(() => quietCommand().parse(['--dev-page-origin', value], { from: 'user' })).toThrow(
      /--dev-page-origin must be a loopback http origin with a port/,
    );
  });

  test.each(['http://localhost:5173', 'http://127.0.0.1:4100'])(
    '--dev-page-origin accepts %s and passes it on unchanged',
    async (value) => {
      const cmd = quietCommand();
      let captured: Record<string, unknown> = {};
      cmd.action((opts: Record<string, unknown>) => {
        captured = opts;
      });
      await cmd.parseAsync(['--dev-page-origin', value], { from: 'user' });
      expect(captured.devPageOrigin).toBe(value);
    },
  );

  test('--mode <value> rejects values outside the browser|app enum (FR13)', () => {
    const cmd = quietCommand();
    expect(() => cmd.parse(['--mode', 'desktop'], { from: 'user' })).toThrow(
      /--mode must be 'browser' or 'app'/,
    );
  });

  test("--mode 'browser' parses successfully (no exit)", () => {
    const cmd = quietCommand();
    let helpDisplayed = false;
    try {
      cmd.parse(['--mode', 'browser', '--help'], { from: 'user' });
    } catch (err) {
      helpDisplayed = (err as { code?: string }).code === 'commander.helpDisplayed';
    }
    expect(helpDisplayed).toBe(true);
  });

  test('--mode=app with detection unavailable exits 1 + emits a contextual notFoundMessage (FR5)', async () => {
    const previousForceBrowser = process.env.OK_FORCE_BROWSER;
    process.env.OK_FORCE_BROWSER = '1';

    const cmd = quietCommand();

    let capturedExitCode: number | undefined;
    let capturedStderr = '';
    const originalExit = process.exit;
    const originalConsoleError = console.error;
    process.exit = ((code?: number) => {
      capturedExitCode = code;
      throw new Error('exit-stub');
    }) as never;
    console.error = (...args: unknown[]) => {
      capturedStderr += `${args.map(String).join(' ')}\n`;
    };

    try {
      await cmd.parseAsync(['--mode', 'app'], { from: 'user' });
    } catch (err) {
      if ((err as Error).message !== 'exit-stub') throw err;
    } finally {
      process.exit = originalExit;
      console.error = originalConsoleError;
      if (previousForceBrowser === undefined) {
        delete process.env.OK_FORCE_BROWSER;
      } else {
        process.env.OK_FORCE_BROWSER = previousForceBrowser;
      }
    }

    expect(capturedExitCode).toBe(1);
    expect(capturedStderr).toContain('OK_FORCE_BROWSER');
    expect(capturedStderr).toMatch(/disabled|unset/i);
    expect(capturedStderr).not.toContain('not found');
  });
});

describe('tryDescribeLockCollision', () => {
  test('overlapping content ownership has an actionable message without a stack', async () => {
    const serverModule = await import('@inkeep/openknowledge-server');
    const err = new serverModule.ServerAuthorityCollisionError({
      projectDir: '/holder',
      scope: { kind: 'tree', path: '/content', excluded: [] },
      pid: process.pid,
      serverInstanceId: 'holder-instance',
    });
    expect(tryDescribeLockCollision(err, '/other', serverModule)).toBe(err.message);
    expect(err.message).toContain('Close that session');
  });

  test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'a lock acquisition cannot read has its remedy as the message, without a stack',
    async () => {
      const serverModule = await import('@inkeep/openknowledge-server');
      const brainDir = await mkdtemp(join(tmpdir(), 'ok-start-unreadable-lock-'));
      const lockDir = join(brainDir, '.openknowledge', 'local');
      const lockPath = join(lockDir, 'server.lock');
      try {
        mkdirSync(lockDir, { recursive: true });
        writeFileSync(lockPath, '{}');
        chmodSync(lockPath, 0o000);
        const err = (() => {
          try {
            serverModule.acquireProcessLock({
              lockName: 'server',
              lockDir,
              metadata: { port: 0, worktreeRoot: brainDir },
            });
          } catch (thrown) {
            return thrown;
          }
          return undefined;
        })();

        expect(tryDescribeLockCollision(err, brainDir, serverModule)).toBe(
          `[server-lock] Could not read the lock at ${lockPath}: EACCES: permission denied, open '${lockPath}'. Restore file and parent-directory access, then retry.`,
        );
      } finally {
        chmodSync(lockPath, 0o600);
        await rm(brainDir, { recursive: true, force: true });
      }
    },
  );
  const noLockFile = () => ({
    status: 'missing' as const,
    lockPath: '/tmp/proj/.openknowledge/local/server.lock',
  });

  function fakeServerModule(opts: {
    meta?: { kind?: string; pid?: number; port?: number; hostname?: string } | null;
    throwOnRead?: boolean;
  }) {
    class ServerLockCollisionError extends Error {}
    return {
      ServerLockCollisionError,
      resolveLockDir: (brainDir: string) => join(brainDir, '.openknowledge', 'local'),
      readServerLock: () => {
        if (opts.throwOnRead) throw new Error('synthetic read failure');
        return opts.meta;
      },
    } as unknown as typeof import('@inkeep/openknowledge-server');
  }

  test('non-lock-collision error → null (caller falls back to generic)', () => {
    const fm = fakeServerModule({ meta: null });
    const result = tryDescribeLockCollision(new TypeError('unrelated'), '/tmp', fm);
    expect(result).toBeNull();
  });

  test("kind='interactive' → generic message (covers terminal AND desktop holders)", () => {
    const fm = fakeServerModule({ meta: { kind: 'interactive', pid: 42, port: 3000 } });
    const err = new fm.ServerLockCollisionError();
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile);
    expect(result).toContain('already running');
    expect(result).not.toContain('desktop');
  });

  test("kind='mcp-spawned' → idle shutdown, then confirm before ending the pid", () => {
    const fm = fakeServerModule({ meta: { kind: 'mcp-spawned', pid: 99, port: 3001 } });
    const err = new fm.ServerLockCollisionError();
    expect(tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile)).toBe(
      `An MCP-spawned server (pid 99) holds this lock; it stops on its own 30 minutes after its last client disconnects. To free it now, end it. Before ending process 99 yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(99)}\`.`,
    );
  });

  test('meta returned but kind absent → already running, confirm before ending the pid', () => {
    const fm = fakeServerModule({ meta: { pid: 4242, port: 3000 } });
    const err = new fm.ServerLockCollisionError();
    expect(tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile)).toBe(
      `OpenKnowledge server is already running on this brain (pid 4242). To replace it, end it and start again. Before ending process 4242 yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(4242)}\`.`,
    );
  });

  test('meta=null → already running', () => {
    const fm = fakeServerModule({ meta: null });
    const err = new fm.ServerLockCollisionError();
    expect(tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile)).toBe(
      'OpenKnowledge server is already running on this brain.',
    );
  });

  test('a holder whose identity is unconfirmed gets the confirm-first explanation, not a kill command', () => {
    const fm = fakeServerModule({ meta: { pid: 42, port: 3000 } });
    const err = new fm.ServerLockCollisionError();
    const lockPath = '/tmp/proj/.openknowledge/local/server.lock';
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, () => ({
      status: 'alive',
      lockPath,
      lock: {
        pid: 42,
        port: 3000,
        hostname: 'host',
        startedAt: '2026-04-16T00:00:00Z',
        worktreeRoot: '/tmp/proj',
      },
      identityCause: 'process-start-mismatch',
    }));
    expect(result).toContain('held by running process 42, whose identity is unconfirmed.');
    expect(result).toContain(
      `Once you have confirmed no OpenKnowledge server is running for this brain, remove ${lockPath}.`,
    );
    expect(result).not.toContain(stopProcessCommand(42));
  });

  test('a confirmed holder is described from the lock it inspected, not a second read', () => {
    const fm = fakeServerModule({ meta: { pid: 4242, port: 3000 } });
    const err = new fm.ServerLockCollisionError();
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, () => ({
      status: 'alive',
      lockPath: '/tmp/proj/.openknowledge/local/server.lock',
      lock: {
        pid: 5151,
        port: 3000,
        hostname: 'host',
        startedAt: '2026-04-16T00:00:00Z',
        worktreeRoot: '/tmp/proj',
      },
    }));
    expect(result).toContain('(pid 5151)');
    expect(result).toContain(stopProcessCommand(5151));
    expect(result).not.toContain('4242');
  });

  test('a lock from another machine is explained without a kill command', () => {
    const fm = fakeServerModule({ meta: { pid: 42, port: 3000 } });
    const err = new fm.ServerLockCollisionError();
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, () => ({
      status: 'foreign-host',
      lockPath: '/tmp/proj/.openknowledge/local/server.lock',
      lock: {
        pid: 42,
        port: 3000,
        hostname: 'other-host',
        startedAt: '2026-04-16T00:00:00Z',
        worktreeRoot: '/tmp/proj',
      },
    }));
    expect(result).toMatch(/^Cannot start: /);
    expect(result).toMatch(/ and start again\.$/);
    expect(result).not.toContain('cleanup');
    expect(result).not.toContain(stopProcessCommand(42));
  });

  test('readServerLock throws → null (defense in depth)', () => {
    const fm = fakeServerModule({ throwOnRead: true });
    const err = new fm.ServerLockCollisionError();
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile);
    expect(result).toBeNull();
  });

  test('serverModule.ServerLockCollisionError missing → null (back-compat)', () => {
    const fm = {
      readServerLock: () => null,
    } as unknown as typeof import('@inkeep/openknowledge-server');
    const err = new Error('any');
    const result = tryDescribeLockCollision(err, '/tmp/proj', fm, noLockFile);
    expect(result).toBeNull();
  });
});

describe('isReapableEphemeralBrainDir', () => {
  test('accepts a direct ok-ephemeral-* child of os.tmpdir()', () => {
    expect(isReapableEphemeralBrainDir(join(tmpdir(), 'ok-ephemeral-abc123'))).toBe(true);
  });

  test('rejects a dir outside the temp root, whatever its name', () => {
    expect(isReapableEphemeralBrainDir('/Users/someone/my-project')).toBe(false);
  });

  test('rejects a temp-root child without the ok-ephemeral- prefix', () => {
    expect(isReapableEphemeralBrainDir(join(tmpdir(), 'my-scratch-project'))).toBe(false);
  });

  test('rejects an ok-ephemeral-* dir nested deeper than the temp root', () => {
    expect(isReapableEphemeralBrainDir(join(tmpdir(), 'nested', 'ok-ephemeral-x'))).toBe(false);
  });

  test('pierces temp-root symlinks via the injected realpath (macOS /tmp → /private/tmp)', () => {
    const realpathFn = (p: string): string =>
      p === '/tmp' || p.startsWith('/tmp/') ? p.replace(/^\/tmp/, '/private/tmp') : p;
    expect(
      isReapableEphemeralBrainDir('/tmp/ok-ephemeral-x', {
        tmpdirFn: () => '/private/tmp',
        realpathFn,
      }),
    ).toBe(true);
  });

  test('resolves a symlink leaf: an ok-ephemeral-* link pointing elsewhere is refused', () => {
    const targetDir = mkdtempSync(join(tmpdir(), 'ok-start-symtarget-'));
    const link = join(tmpdir(), `ok-ephemeral-link-${basename(targetDir)}`);
    symlinkSync(targetDir, link);
    try {
      expect(isReapableEphemeralBrainDir(link)).toBe(false);
    } finally {
      rmSync(link, { force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test('accepts a real mkdtemp ok-ephemeral-* dir on this OS (symlinked temp prefix and all)', () => {
    const real = mkdtempSync(join(tmpdir(), 'ok-ephemeral-'));
    try {
      expect(isReapableEphemeralBrainDir(real)).toBe(true);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});

describe('reapSingleFileSessionDir', () => {
  let sessionDir: string;
  let log: { warn: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    sessionDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ephemeral-reap-')));
    log = { warn: vi.fn() };
  });

  afterEach(() => {
    if (existsSync(sessionDir)) chmodSync(sessionDir, 0o700);
    rmSync(sessionDir, { recursive: true, force: true });
  });

  test('removes a session folder whose session settled', async () => {
    await recordSingleFileSessionSettled(sessionDir, { warn: () => {} });
    await reapSingleFileSessionDir(sessionDir, { file: '/docs/notes.md', log });
    expect(existsSync(sessionDir)).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
  });

  test('keeps a session folder whose settle never finished, and names the file', async () => {
    await reapSingleFileSessionDir(sessionDir, { file: '/docs/notes.md', log });
    expect(existsSync(sessionDir)).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionDir, outcome: 'kept-unsettled' }),
      expect.stringContaining('/docs/notes.md'),
    );
  });

  test('says nothing about a folder that is already gone', async () => {
    rmSync(sessionDir, { recursive: true, force: true });
    await reapSingleFileSessionDir(sessionDir, { log });
    expect(log.warn).not.toHaveBeenCalled();
  });

  test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'reports a reap failure with the folder and its cause rather than throwing it',
    async () => {
      writeFileSync(join(sessionDir, 'held.txt'), 'kept');
      await recordSingleFileSessionSettled(sessionDir, { warn: () => {} });
      chmodSync(sessionDir, 0o500);
      await expect(reapSingleFileSessionDir(sessionDir, { log })).resolves.toBeUndefined();
      expect(existsSync(join(sessionDir, 'held.txt'))).toBe(true);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'reap-failed' }),
        expect.stringContaining(
          `[single-file] could not remove the session folder ${sessionDir}: EACCES`,
        ),
      );
    },
  );

  test('never removes a folder outside the throwaway prefix, and names it', async () => {
    const ordinary = realpathSync(mkdtempSync(join(tmpdir(), 'ok-start-ordinary-')));
    try {
      await recordSingleFileSessionSettled(ordinary, { warn: () => {} });
      await reapSingleFileSessionDir(ordinary, { log });
      expect(existsSync(ordinary)).toBe(true);
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'left-in-place' }),
        expect.stringContaining(`[single-file] leaving ${ordinary} in place`),
      );
    } finally {
      rmSync(ordinary, { recursive: true, force: true });
    }
  });
});

describe('removeUnusedSessionDir', () => {
  test('removes a session folder that no session ever settled', async () => {
    const sessionDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ephemeral-unused-')));
    const log = { warn: vi.fn() };
    try {
      writeFileSync(join(sessionDir, 'seed.txt'), 'seed');
      await removeUnusedSessionDir(sessionDir, { log });
      expect(existsSync(sessionDir)).toBe(false);
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

describe('parseOnlyModule', () => {
  test('accepts server', () => {
    expect(parseOnlyModule('server')).toBe('server');
  });

  test('rejects ui (retired with ui.lock) and anything else', () => {
    expect(() => parseOnlyModule('ui')).toThrow(/--only must be/);
    expect(() => parseOnlyModule('api')).toThrow(/--only must be/);
  });
});

describe('resolveBundledReactShellDir (candidate-path probe)', () => {
  test('returns the first candidate that exists', () => {
    const dir = resolveBundledReactShellDir(() => true);
    expect(dir).not.toBeUndefined();
    expect(dir?.endsWith('public')).toBe(true);
  });

  test('returns undefined when no candidate exists (→ API/MCP-only degrade)', () => {
    expect(resolveBundledReactShellDir(() => false)).toBeUndefined();
  });

  test('inside a packaged desktop app, serves the app window bundle beside app.asar', () => {
    const present = new Set([
      '/OK.app/Contents/Resources/app.asar',
      '/OK.app/Contents/Resources/app',
    ]);
    expect(
      resolveBundledReactShellDir((p) => present.has(p), '/OK.app/Contents/Resources/cli/dist'),
    ).toBe('/OK.app/Contents/Resources/app');
  });

  test('outside a packaged desktop app, never serves a sibling app source dir', () => {
    const present = new Set(['/repo/packages/app']);
    expect(
      resolveBundledReactShellDir((p) => present.has(p), '/repo/packages/cli/dist'),
    ).toBeUndefined();
  });
});

describe('resolveStartShellDir (the Wave 3 default-flip decision)', () => {
  const bundled = () => '/bundled/dist';
  const noBundle = () => undefined;

  test('default: resolves the bundled shell — the flip', () => {
    expect(
      resolveStartShellDir({
        explicitDir: undefined,
        only: undefined,
        findBundledDir: bundled,
      }),
    ).toEqual({ dir: '/bundled/dist', missingBundle: false });
  });

  test('explicit --react-shell-dist-dir always wins', () => {
    expect(
      resolveStartShellDir({
        explicitDir: '/explicit',
        only: undefined,
        findBundledDir: noBundle,
      }).dir,
    ).toBe('/explicit');
  });

  test('--only server opts out of the UI module entirely', () => {
    expect(
      resolveStartShellDir({
        explicitDir: undefined,
        only: 'server',
        findBundledDir: bundled,
      }),
    ).toEqual({ dir: undefined, missingBundle: false });
  });

  test('missing bundle degrades (API/MCP-only) and is flagged for the warning', () => {
    expect(
      resolveStartShellDir({
        explicitDir: undefined,
        only: undefined,
        findBundledDir: noBundle,
      }),
    ).toEqual({ dir: undefined, missingBundle: true });
  });
});

describe('shouldOpenBrowser (interactive default open)', () => {
  const base = {
    openBrowser: true,
    isTTY: true,
    ephemeral: false,
    only: undefined,
    servesUi: true,
  } as const;

  test('interactive start serving the UI opens by default', () => {
    expect(shouldOpenBrowser({ ...base })).toBe(true);
  });

  test('--no-open-browser suppresses', () => {
    expect(shouldOpenBrowser({ ...base, openBrowser: false })).toBe(false);
  });

  test('no TTY (spawned/CI) stays quiet', () => {
    expect(shouldOpenBrowser({ ...base, isTTY: false })).toBe(false);
  });

  test('ephemeral single-file stays quiet (owns its own open flow)', () => {
    expect(shouldOpenBrowser({ ...base, ephemeral: true })).toBe(false);
  });

  test('--only server stays quiet', () => {
    expect(shouldOpenBrowser({ ...base, only: 'server' })).toBe(false);
  });

  test('a start that ended up serving no shell stays quiet', () => {
    expect(shouldOpenBrowser({ ...base, servesUi: false })).toBe(false);
  });
});

describe('resolveServerReuse (spawn-or-reuse)', () => {
  const immediate = { now: () => 0, sleep: async () => {}, timeoutMs: 1000, pollIntervalMs: 10 };

  test('ui-capable holder: reports the lock v2 url (the canonical one-URL contract)', async () => {
    const info = await resolveServerReuse({
      ...immediate,
      readServerLock: () => ({
        pid: 42,
        port: 24_550,
        url: 'http://127.0.0.1:24550',
        kind: 'interactive',
        capabilities: ['http', 'ws', 'ui'],
      }),
    });
    expect(info).toEqual({
      url: 'http://127.0.0.1:24550',
      kind: 'interactive',
      pid: 42,
      servesUi: true,
    });
  });

  test('explicit no-ui holder (--only server): reports the server address, servesUi false', async () => {
    const info = await resolveServerReuse({
      ...immediate,
      readServerLock: () => ({
        pid: 42,
        port: 24_550,
        url: 'http://127.0.0.1:24550',
        capabilities: ['http', 'ws'],
      }),
    });
    expect(info?.url).toBe('http://127.0.0.1:24550');
    expect(info?.servesUi).toBe(false);
  });

  test('no ui anywhere: falls back to the server address', async () => {
    const info = await resolveServerReuse({
      ...immediate,
      readServerLock: () => ({ pid: 42, port: 24_550 }),
    });
    expect(info?.url).toBe('http://127.0.0.1:24550');
  });

  test('polls through the pre-listen port-0 sentinel to the bound port', async () => {
    let clock = 0;
    let reads = 0;
    const info = await resolveServerReuse({
      readServerLock: () => {
        reads += 1;
        return reads < 3
          ? { pid: 42, port: 0 }
          : {
              pid: 42,
              port: 24_550,
              url: 'http://127.0.0.1:24550',
              capabilities: ['http', 'ws', 'ui'],
            };
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeoutMs: 1000,
      pollIntervalMs: 10,
    });
    expect(info?.url).toBe('http://127.0.0.1:24550');
  });

  test('draining holder yields null (caller falls back to the error path)', async () => {
    const info = await resolveServerReuse({
      ...immediate,
      readServerLock: () => ({ pid: 42, port: 24_550, draining: true }),
    });
    expect(info).toBeNull();
  });

  test('sentinel that never binds times out to null', async () => {
    let clock = 0;
    const info = await resolveServerReuse({
      readServerLock: () => ({ pid: 42, port: 0 }),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeoutMs: 100,
      pollIntervalMs: 10,
    });
    expect(info).toBeNull();
  });

  test('missing lock yields null', async () => {
    const info = await resolveServerReuse({
      ...immediate,
      readServerLock: () => null,
    });
    expect(info).toBeNull();
  });

  test('missing lock while the owner is still opening waits for its lock', async () => {
    let clock = 0;
    let reads = 0;
    const info = await resolveServerReuse({
      readServerLock: () => {
        reads += 1;
        return reads < 5 ? null : { pid: 42, port: 24_550 };
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeoutMs: 1000,
      pollIntervalMs: 10,
      ownerOpening: () => true,
    });
    expect(info?.pid).toBe(42);
  });

  test('missing lock stops waiting once the opening owner is gone', async () => {
    let clock = 0;
    let checks = 0;
    const info = await resolveServerReuse({
      readServerLock: () => null,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeoutMs: 1000,
      pollIntervalMs: 10,
      ownerOpening: () => {
        checks += 1;
        return checks < 3;
      },
    });
    expect(info).toBeNull();
    expect(clock).toBe(20);
  });

  test('an owner that never publishes its lock times out to null', async () => {
    let clock = 0;
    const info = await resolveServerReuse({
      readServerLock: () => null,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      timeoutMs: 100,
      pollIntervalMs: 10,
      ownerOpening: () => true,
    });
    expect(info).toBeNull();
    expect(clock).toBe(100);
  });
});

describe('formatServerReuseNotice', () => {
  test("kind='interactive' gets the neutral copy — it covers terminal AND desktop holders", () => {
    const lines = formatServerReuseNotice({
      url: 'http://127.0.0.1:1',
      kind: 'interactive',
      pid: 7,
      servesUi: true,
    });
    expect(lines[0]).toContain('already running');
    expect(lines[0]).not.toContain('desktop');
    expect(lines.join('\n')).toContain('http://127.0.0.1:1');
  });

  test('names the mcp-spawned holder and the generic holder', () => {
    expect(
      formatServerReuseNotice({ url: 'u', kind: 'mcp-spawned', pid: 7, servesUi: true })[0],
    ).toContain('MCP-spawned');
    expect(formatServerReuseNotice({ url: 'u', pid: 7, servesUi: false })[0]).toContain(
      'already running',
    );
  });

  test('asks to confirm the holder before giving its kill command', () => {
    expect(formatServerReuseNotice({ url: 'u', pid: 7, servesUi: true })[2]).toBe(
      `Leaving it running — for a fresh server, end it first. Before ending process 7 yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(7)}\`.`,
    );
    expect(
      formatServerReuseNotice({ url: 'u', kind: 'mcp-spawned', pid: 7, servesUi: true })[2],
    ).toBe(
      `Leaving it running — it stops on its own 30 minutes after its last client disconnects. For a fresh server, end it first. Before ending process 7 yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(7)}\`.`,
    );
  });
});

describe('parseIdleShutdownFlag (--idle-shutdown, Table 3 semantics)', () => {
  test("'off' is preserved as a string (idleShutdownToMs maps it to null)", () => {
    expect(parseIdleShutdownFlag('off')).toBe('off');
    expect(idleShutdownToMs(parseIdleShutdownFlag('off'))).toBeNull();
  });

  test('valid durations pass through as strings (converted to ms at the boundary)', () => {
    expect(parseIdleShutdownFlag('90s')).toBe('90s');
    expect(parseIdleShutdownFlag('30m')).toBe('30m');
    expect(parseIdleShutdownFlag('2h')).toBe('2h');
    expect(idleShutdownToMs(parseIdleShutdownFlag('90s'))).toBe(90_000);
    expect(idleShutdownToMs(parseIdleShutdownFlag('2h'))).toBe(7_200_000);
  });

  test('rejects unitless, zero-led, and unknown-unit values', () => {
    for (const bad of ['30', '0s', '05m', '1d', 'forever', '']) {
      expect(() => parseIdleShutdownFlag(bad)).toThrow(/--idle-shutdown/);
    }
  });
});

describe('--idle-shutdown threading through Commander (regression)', () => {
  async function captureParsedOpts(argv: string[]): Promise<Record<string, unknown>> {
    const cmd = startCommand();
    cmd.exitOverride();
    cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    let captured: Record<string, unknown> = {};
    cmd.action((opts: Record<string, unknown>) => {
      captured = opts;
    });
    await cmd.parseAsync(argv, { from: 'user' });
    return captured;
  }

  test('--idle-shutdown off survives Commander and resolves to null (no idle shutdown)', async () => {
    const opts = await captureParsedOpts(['--idle-shutdown', 'off']);
    expect(opts.idleShutdown).toBe('off');
    expect(idleShutdownToMs(opts.idleShutdown as string)).toBeNull();
  });

  test('--idle-shutdown 90s survives Commander and resolves to 90000 ms', async () => {
    const opts = await captureParsedOpts(['--idle-shutdown', '90s']);
    expect(opts.idleShutdown).toBe('90s');
    expect(idleShutdownToMs(opts.idleShutdown as string)).toBe(90_000);
  });

  test('no --idle-shutdown flag leaves the value undefined (derived default applies)', async () => {
    const opts = await captureParsedOpts([]);
    expect(opts.idleShutdown).toBeUndefined();
  });
});

describe('startCommand — flag-conflict guards (exit 2)', () => {
  function quietCommand() {
    const cmd = startCommand();
    cmd.exitOverride();
    cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} });
    return cmd;
  }

  async function captureGuard(
    argv: string[],
  ): Promise<{ code: number | undefined; stderr: string }> {
    const cmd = quietCommand();
    let code: number | undefined;
    let stderr = '';
    const originalExit = process.exit;
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.exit = ((c?: number) => {
      code = c;
      throw new Error('exit-stub');
    }) as never;
    process.stderr.write = ((chunk: unknown) => {
      stderr += String(chunk);
      return true;
    }) as never;
    try {
      await cmd.parseAsync(argv, { from: 'user' });
    } catch (err) {
      if ((err as Error).message !== 'exit-stub') throw err;
    } finally {
      process.exit = originalExit;
      process.stderr.write = originalWrite;
    }
    return { code, stderr };
  }

  test('--only server + --react-shell-dist-dir exits 2', async () => {
    const { code, stderr } = await captureGuard([
      '--only',
      'server',
      '--react-shell-dist-dir',
      '/tmp/shell',
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain('--react-shell-dist-dir');
  });
});

describe('start messages name the running channel command', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('Stable names its app and openknowledge in the missing-setup error', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    expect(new OpenKnowledgeDirMissingError('/p').message).toBe(
      "This directory isn't set up yet. To make it a brain, open it in OpenKnowledge, or run `openknowledge brains create_local --op.source existing --op.folder .` in it.",
    );
  });

  test('Beta names its app and openknowledge-beta in the missing-setup error', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    expect(new OpenKnowledgeDirMissingError('/p').message).toBe(
      "This directory isn't set up yet. To make it a brain, open it in OpenKnowledge Beta, or run `openknowledge-beta brains create_local --op.source existing --op.folder .` in it.",
    );
  });
});

describe('bootStartServer boots the store-backed host', () => {
  let sandbox: string;
  let booted: BootedStartServer | null = null;
  let ownedElsewhere: string[] = [];

  beforeEach(async () => {
    sandbox = realpathSync(await mkdtemp(resolve(tmpdir(), 'ok-start-host-')));
    writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
    vi.stubEnv('HOME', join(sandbox, 'home'));
    vi.stubEnv('OK_TEST_STATE_ROOT', join(sandbox, 'state'));
  });

  afterEach(async () => {
    await booted?.destroy().catch(() => undefined);
    booted = null;
    await rm(sandbox, { recursive: true, force: true });
    for (const dir of ownedElsewhere) await rm(dir, { recursive: true, force: true });
    ownedElsewhere = [];
  });

  function sandboxedFolder(name: string): string {
    const folder = join(sandbox, name);
    mkdirSync(join(folder, '.openknowledge'), { recursive: true });
    writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
    writeFileSync(join(folder, 'note.md'), '# Note\n');
    return folder;
  }

  async function runtimeProfile(port: number): Promise<unknown> {
    return JSON.parse((await fetchText(port, '/v1/brains/local/bootstrap')).body).runtimeProfile;
  }

  test('a sandboxed folder boots on the store-backed host', async () => {
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: sandboxedFolder('store'),
      host: TEST_HOST,
      skipAutoInit: true,
      idleThresholdMs: null,
    });
    const lock = readServerLock(booted.lockDir);
    expect(lock === null ? null : lockServesV1BrainFamilies(lock)).toBe(true);
    expect(await runtimeProfile(booted.port)).toBe('store-backed');
    expect(await booted.settleProjection(5_000)).toBe(true);
  });

  async function bootStoreBackedSingleFile(ownsBrainDir: boolean): Promise<string> {
    const brainDir = realpathSync(await mkdtemp(resolve(tmpdir(), 'ok-ephemeral-')));
    ownedElsewhere.push(brainDir);
    const looseDir = join(brainDir, 'loose');
    mkdirSync(looseDir);
    writeFileSync(join(looseDir, 'note.md'), '# Note\n');
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: brainDir,
      host: TEST_HOST,
      skipAutoInit: true,
      idleThresholdMs: null,
      singleFile: join(looseDir, 'note.md'),
      brainDir,
      ownsBrainDir,
    });
    expect(await runtimeProfile(booted.port)).toBe('store-backed');
    return brainDir;
  }

  test('a store-backed single-file session removes the folder it owns once it closes', async () => {
    const brainDir = await bootStoreBackedSingleFile(true);
    await booted?.destroy();
    booted = null;
    expect(existsSync(brainDir)).toBe(false);
  });

  test('a store-backed single-file session leaves a folder it does not own', async () => {
    const brainDir = await bootStoreBackedSingleFile(false);
    await booted?.destroy();
    booted = null;
    expect(existsSync(join(brainDir, 'loose', 'note.md'))).toBe(true);
  });

  test('a folder outside any test sandbox boots on the store-backed host', async () => {
    const outside = realpathSync(await mkdtemp(resolve(tmpdir(), 'ok-start-unsandboxed-')));
    ownedElsewhere.push(outside);
    mkdirSync(join(outside, '.openknowledge'), { recursive: true });
    writeFileSync(join(outside, '.openknowledge', 'config.yml'), '');
    writeFileSync(join(outside, 'note.md'), '# Note\n');
    booted = await bootStartServer({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      cwd: outside,
      host: TEST_HOST,
      skipAutoInit: true,
      idleThresholdMs: null,
    });
    const lock = readServerLock(booted.lockDir);
    expect(lock === null ? null : lockServesV1BrainFamilies(lock)).toBe(true);
    expect(await runtimeProfile(booted.port)).toBe('store-backed');
  });
});

describe('bootStartServer — an existing brain in a place that cannot be one is not started', () => {
  let tmpDir: string;
  let home: string;
  let originalHome: string | undefined;
  let booted: BootedStartServer | null = null;

  const brainAt = (folder: string): string => {
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    return folder;
  };

  const bootIn = (cwd: string) => bootStartServer({ cwd, host: TEST_HOST, skipAutoInit: false });

  beforeEach(async () => {
    tmpDir = realpathSync(await mkdtemp(resolve(tmpdir(), 'ok-start-unsafe-brain-')));
    home = resolve(tmpDir, 'people', 'someone');
    mkdirSync(home, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(async () => {
    await booted?.destroy();
    booted = null;
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  test('a home folder left with brain config from before home was refused does not start', async () => {
    brainAt(home);

    const outcome = await bootIn(home).then(
      async (booted) => {
        await booted.destroy();
        return 'started';
      },
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(UnsafeBrainFolderError);
    expect(outcome).toMatchObject({ location: 'home-directory' });
    expect((outcome as Error).message).toContain(home);
    expect((outcome as Error).message).toContain('Refusing to start');
  });

  test('a brain config in a system folder does not start', async () => {
    const system = brainAt(resolve(tmpDir, 'people'));

    const outcome = await bootIn(system).then(
      async (booted) => {
        await booted.destroy();
        return 'started';
      },
      (error: unknown) => error,
    );

    expect(outcome).toBeInstanceOf(UnsafeBrainFolderError);
    expect(outcome).toMatchObject({ location: 'system-directory' });
  });

  test('a brain inside the home folder still starts', async () => {
    booted = await bootIn(brainAt(resolve(home, 'notes')));

    expect(booted.port).toBeGreaterThan(0);
  });
});

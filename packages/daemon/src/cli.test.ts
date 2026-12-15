import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { DaemonUsageError, parseDaemonArgs, runCli } from './cli.ts';
import { FolderLock } from './folder-lock.ts';
import type { DaemonLogger } from './logger.ts';
import type { SyncCoordinator } from './sync-coordinator.ts';

interface LogRecord {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly obj: object;
  readonly msg?: string;
}

function capturingLogger(): { logger: DaemonLogger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const sink =
    (level: LogRecord['level']) =>
    (obj: object, msg?: string): void => {
      records.push({ level, obj, msg });
    };
  return {
    logger: { debug: sink('debug'), info: sink('info'), warn: sink('warn'), error: sink('error') },
    records,
  };
}

describe('parseDaemonArgs', () => {
  test('Desktop auth derives the brain from its URL and isolates state by brain and folder', () => {
    const brainId = '11111111-1111-4111-8111-111111111111';
    const cloud = [
      '--auth',
      'desktop',
      '--server',
      `https://cloud.example.com/projects/${brainId}/notes`,
    ];
    const args = parseDaemonArgs([...cloud, '--folder', '/one']);
    expect(args).toMatchObject({
      auth: 'desktop',
      workspaceId: brainId,
      serverUrl: `https://cloud.example.com/brains/${brainId}`,
    });
    expect(args.stateDir).not.toBe(parseDaemonArgs([...cloud, '--folder', '/two']).stateDir);
    expect(() => parseDaemonArgs([...cloud, '--folder', '/one', '--workspace', brainId])).toThrow(
      DaemonUsageError,
    );
    expect(() =>
      parseDaemonArgs(['--auth', 'unknown', '--folder', '/one', '--server', 'https://example.com']),
    ).toThrow(DaemonUsageError);
  });
  test('parses folder, server, workspace and an explicit state dir', () => {
    const args = parseDaemonArgs([
      '--folder',
      '/tmp/notes',
      '--server',
      'http://localhost:3000',
      '--workspace',
      'ws-1',
      '--state-dir',
      '/tmp/state',
    ]);
    expect(args).toEqual({
      folder: '/tmp/notes',
      serverUrl: 'http://localhost:3000',
      workspaceId: 'ws-1',
      stateDir: '/tmp/state',
    });
  });

  test('defaults the state dir when it is omitted', () => {
    const args = parseDaemonArgs(['--folder', '/n', '--server', 'http://x', '--workspace', 'w']);
    expect(args.stateDir.length).toBeGreaterThan(0);
    expect(args.stateDir).not.toBe('/n');
  });

  test('rejects a missing --folder', () => {
    expect(() => parseDaemonArgs(['--server', 'http://x', '--workspace', 'w'])).toThrow(
      DaemonUsageError,
    );
  });

  test('rejects a missing --server', () => {
    expect(() => parseDaemonArgs(['--folder', '/n', '--workspace', 'w'])).toThrow(DaemonUsageError);
  });

  test('rejects a missing --workspace', () => {
    expect(() => parseDaemonArgs(['--folder', '/n', '--server', 'http://x'])).toThrow(
      DaemonUsageError,
    );
  });

  test('rejects a flag with no value', () => {
    expect(() => parseDaemonArgs(['--folder', '--server', 'http://x'])).toThrow(DaemonUsageError);
  });
});

describe('runCli', () => {
  let folder: string;
  let stateDir: string;
  const running: SyncCoordinator[] = [];
  const heldLocks: FolderLock[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-cli-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-cli-state-')));
    tempDirs.push(folder, stateDir);
  });

  afterEach(async () => {
    for (const daemon of running.splice(0)) await daemon.stop();
    for (const lock of heldLocks.splice(0)) lock.release();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('a bad invocation exits 2 without binding', async () => {
    const { logger, records } = capturingLogger();
    const result = await runCli(['--folder', folder], { logger });
    expect(result.code).toBe(2);
    expect(result.daemon).toBeUndefined();
    expect(records.some((r) => r.level === 'error')).toBe(true);
  });

  test('failed cloud authentication exits before creating sync state or binding the folder', async () => {
    const { logger } = capturingLogger();
    const untouchedState = join(stateDir, 'not-created');
    const result = await runCli(
      [
        '--auth',
        'desktop',
        '--folder',
        folder,
        '--server',
        'https://cloud.example.com/projects/11111111-1111-4111-8111-111111111111',
        '--state-dir',
        untouchedState,
      ],
      {
        logger,
        desktopTransport: async () => ({ fetch: async () => new Response(null, { status: 401 }) }),
      },
    );
    expect(result.code).toBe(1);
    expect(result.daemon).toBeUndefined();
    expect(existsSync(untouchedState)).toBe(false);
  });

  test('the cloud preflight lists one document of the brain through the public API', async () => {
    const { logger, records } = capturingLogger();
    const brainId = '11111111-1111-4111-8111-111111111111';
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const result = await runCli(
      [
        '--auth',
        'desktop',
        '--folder',
        folder,
        '--server',
        `https://cloud.example.com/projects/${brainId}`,
        '--state-dir',
        join(stateDir, 'preflight'),
      ],
      {
        logger,
        desktopTransport: async () => ({
          fetch: async (url, init) => {
            requests.push({ url, init });
            return Response.json(
              { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Project unavailable' },
              { status: 503 },
            );
          },
        }),
      },
    );
    expect(result.code).toBe(1);
    expect(requests).toHaveLength(1);
    const request = new URL(requests[0]?.url ?? '');
    expect(request.origin).toBe('https://cloud.example.com');
    expect(request.pathname).toBe(`/brains/${brainId}/v1/brains/${brainId}/files`);
    expect(request.searchParams.get('limit')).toBe('1');
    expect(requests[0]?.init?.method).toBe('GET');
    expect(requests[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(requests[0]?.init?.redirect).toBe('error');
    const requestId = new Headers(requests[0]?.init?.headers).get('x-request-id');
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    const failure = records.find((record) => record.msg === 'daemon startup failed');
    expect(String((failure?.obj as { err?: Error } | undefined)?.err?.message)).toBe(
      `Cloud project preflight failed: 503 Project unavailable (request ${requestId})`,
    );
  });

  test('a valid invocation binds the folder and reports the running daemon', async () => {
    const result = await runCli(
      [
        '--folder',
        folder,
        '--server',
        'http://127.0.0.1:1',
        '--workspace',
        'ws',
        '--state-dir',
        stateDir,
      ],
      { logger: capturingLogger().logger },
    );
    expect(result.code).toBe(0);
    expect(result.daemon).toBeDefined();
    if (result.daemon) running.push(result.daemon);
    expect(result.daemon?.folder).toBe(folder);
    expect(result.daemon?.folderSync).not.toBeNull();
    expect(result.daemon?.safety.holds()).toContain('access-unavailable');
  });

  test('only a legacy harness can start the CLI without folder sync operations', async () => {
    const result = await runCli(
      [
        '--folder',
        folder,
        '--server',
        'http://127.0.0.1:1',
        '--workspace',
        'ws',
        '--state-dir',
        stateDir,
      ],
      { logger: capturingLogger().logger, legacyOperations: true },
    );
    expect(result.code).toBe(0);
    if (result.daemon) running.push(result.daemon);
    expect(result.daemon?.folderSync).toBeNull();
    expect(result.daemon?.safety.holds()).toEqual([]);
  });

  test('binding an already-bound folder exits 1 with a clear error', async () => {
    heldLocks.push(FolderLock.acquire({ folder, stateDir }));

    const { logger, records } = capturingLogger();
    const result = await runCli(
      [
        '--folder',
        folder,
        '--server',
        'http://127.0.0.1:1',
        '--workspace',
        'ws',
        '--state-dir',
        stateDir,
      ],
      { logger },
    );

    expect(result.code).toBe(1);
    expect(result.daemon).toBeUndefined();
    const refusal = records.find((r) => r.level === 'error');
    expect(refusal?.msg).toContain(folder);
  });

  test('stopping a CLI-started daemon releases the lock so the folder can be rebound', async () => {
    const args = [
      '--folder',
      folder,
      '--server',
      'http://127.0.0.1:1',
      '--workspace',
      'ws',
      '--state-dir',
      stateDir,
    ];

    const first = await runCli(args, { logger: capturingLogger().logger });
    expect(first.code).toBe(0);
    const daemon = first.daemon;
    if (daemon === undefined) throw new Error('expected a running daemon');
    expect(existsSync(daemon.lockPath)).toBe(true);

    await daemon.stop();
    expect(existsSync(daemon.lockPath)).toBe(true);

    const second = await runCli(args, { logger: capturingLogger().logger });
    expect(second.code).toBe(0);
    if (second.daemon) running.push(second.daemon);
  });
});

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  formatSpawnAttemptHeader,
  LOCAL_DIR,
  OPENKNOWLEDGE_DIR,
  SPAWN_ERROR_LOG,
} from '@inkeep/openknowledge-core';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import {
  prepareSpawnBrainLogsDir,
  type ServerLockMetadata,
  V1_BRAIN_FAMILIES_CAPABILITY,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { START_OWNER_BUSY_EXIT_CODE } from '../../constants.ts';
import { parseSpawnTimeoutEnv, resolveMcpHttpUrl } from './server-url.ts';

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const liveLock: ServerLockMetadata = {
  pid: 1234,
  hostname: 'test-host',
  port: 4123,
  startedAt: '2026-04-29T00:00:00Z',
  worktreeRoot: '/tmp/project',
  runtimeVersion: '9.9.9',
};

describe('MCP stdio shim server resolution', () => {
  let tmp: string;
  let fixture: string;
  let lockDir: string;

  beforeEach(async () => {
    fixture = await mkdtemp(resolve(tmpdir(), 'ok-mcp-shim-'));
    tmp = resolve(fixture, 'project');
    mkdirSync(tmp);
    vi.stubEnv('HOME', resolve(fixture, 'home'));
    vi.stubEnv('USERPROFILE', resolve(fixture, 'home'));
    lockDir = resolve(tmp, OPENKNOWLEDGE_DIR, LOCAL_DIR);
  });

  afterEach(async () => {
    await rm(fixture, { recursive: true, force: true });
  });

  test.each(['foreign-lease', 'blocked-namespace'])(
    'default spawn preparation keeps MCP stdout clean (%s)',
    async (scenario) => {
      const registryPath = resolve(fixture, 'authority.sqlite');
      const namespace = await prepareSpawnBrainLogsDir(tmp, {
        authorityRegistryPath: registryPath,
      });
      if (scenario === 'foreign-lease') {
        const database = new DatabaseSync(registryPath);
        try {
          database
            .prepare('INSERT INTO server_authority VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(
              randomUUID(),
              randomUUID(),
              process.pid,
              'future-protocol:v2',
              tmp,
              JSON.stringify({ kind: 'tree', path: tmp, excluded: [] }),
              new Date().toISOString(),
            );
        } finally {
          database.close();
        }
      } else {
        rmSync(namespace, { recursive: true });
        writeFileSync(namespace, 'namespace obstruction');
      }
      const code = `
      const { resolveMcpHttpUrl } = await import(${JSON.stringify(new URL('./server-url.ts', import.meta.url).href)});
      process.argv[1] = ${JSON.stringify(fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url)))};
      try {
        await resolveMcpHttpUrl({
          projectDir: ${JSON.stringify(tmp)},
          lockDir: ${JSON.stringify(lockDir)}, authorityRegistryPath: ${JSON.stringify(registryPath)},
          readLock: () => null, isAlive: () => false,
          spawn: () => { throw new Error('fixture-spawn-failure'); },
        });
        throw new Error('Unexpected successful spawn');
      } catch (error) {
        process.stderr.write('RESULT=' + JSON.stringify({ message: error.message }) + String.fromCharCode(10));
      }
    `;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: {
          ...process.env,
          LOG_LEVEL: 'info',
          OK_CONSOLE_LEVEL: 'info',
          NODE_ENV: 'production',
        },
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      });
      expect(
        child.status,
        [child.error?.message, child.signal, child.stderr].filter(Boolean).join('\n'),
      ).toBe(0);
      const line = child.stderr.split('\n').find((value) => value.startsWith('RESULT='));
      expect(line).toBeDefined();
      const result = JSON.parse(line?.slice('RESULT='.length) ?? '{}') as { message: string };
      expect({ stdout: child.stdout, message: result.message }).toEqual({
        stdout: '',
        message: expect.stringContaining(
          scenario === 'blocked-namespace'
            ? 'spawn failed: could not prepare server-start diagnostics:'
            : 'spawn failed: fixture-spawn-failure',
        ),
      });
      expect(result.message).toContain('Run `openknowledge start` in the target brain');
    },
  );

  test('async diagnostic preparation failures retain their cause and server-start guidance', async () => {
    const cause = new Error('fixture registry unavailable');
    const spawn = vi.fn();
    const error: unknown = await resolveMcpHttpUrl({
      projectDir: tmp,
      lockDir,
      readLock: () => null,
      isAlive: () => false,
      openErrorLog: async () => {
        throw cause;
      },
      spawn,
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBe(cause);
    expect((error as Error).message).toContain('spawn failed:');
    expect((error as Error).message).toContain('Run `openknowledge start` in the target brain');
    expect(spawn).not.toHaveBeenCalled();
  });

  test('captures startup stderr in the project log folder, not the lock folder', async () => {
    const stderrPath = resolve(okBrainLogsDir(tmp), SPAWN_ERROR_LOG);

    await expect(
      resolveMcpHttpUrl({
        projectDir: tmp,
        authorityRegistryPath: resolve(fixture, 'authority.sqlite'),
        lockDir,
        readLock: () => null,
        isAlive: () => false,
        spawn: ((
          _cmd: string,
          _args: readonly string[],
          options: { stdio: readonly [string, string, number] },
        ) => {
          writeSync(options.stdio[2], 'captured startup cause\n');
          throw new Error('startup failed');
        }) as never,
      }),
    ).rejects.toThrow('spawn failed: startup failed stderr:\ncaptured startup cause');

    expect(readFileSync(stderrPath, 'utf8')).toContain('captured startup cause');
    expect(existsSync(resolve(lockDir, SPAWN_ERROR_LOG))).toBe(false);
  });

  test('draining lock waits for the predecessor to exit, then spawns', async () => {
    const drainingLock: ServerLockMetadata = { ...liveLock, draining: true };
    let reads = 0;
    const calls: string[] = [];
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => {
        reads += 1;
        if (reads <= 3) return drainingLock;
        if (reads <= 5) return null;
        return liveLock;
      },
      isAlive: () => true,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      spawn: ((cmd: string) => {
        calls.push(cmd);
        return { on: () => {}, unref: () => {} };
      }) as never,
      timeoutMs: 1000,
      pollIntervalMs: 1,
    });

    expect(url).toBe('http://127.0.0.1:4123/mcp');
    expect(calls).toHaveLength(1);
  });

  test('draining lock replaced by a fresh live server resolves WITHOUT spawning', async () => {
    const drainingLock: ServerLockMetadata = { ...liveLock, draining: true };
    const freshLock: ServerLockMetadata = { ...liveLock, pid: 5678, port: 4999 };
    let reads = 0;
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => {
        reads += 1;
        return reads <= 2 ? drainingLock : freshLock;
      },
      isAlive: () => true,
      sleep: async () => {},
      spawn: (() => {
        throw new Error('should not spawn — a fresh server appeared during the drain wait');
      }) as never,
      timeoutMs: 1000,
      pollIntervalMs: 1,
    });

    expect(url).toBe('http://127.0.0.1:4999/mcp');
  });

  test('live lock resolves directly to the /mcp HTTP URL', async () => {
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => liveLock,
      isAlive: (pid) => pid === liveLock.pid,
      spawn: (() => {
        throw new Error('should not spawn');
      }) as never,
    });

    expect(url).toBe('http://127.0.0.1:4123/mcp');
  });

  test('each resolution re-reads the lock, so the next call after a restart reaches the new server', async () => {
    let lock: ServerLockMetadata = liveLock;
    const resolveNow = () =>
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => lock,
        isAlive: (pid) => pid === lock.pid,
        spawn: (() => {
          throw new Error('should not spawn');
        }) as never,
      });

    expect((await resolveNow()).url).toBe('http://127.0.0.1:4123/mcp');
    lock = { ...liveLock, pid: liveLock.pid + 1, port: 4999 };
    expect((await resolveNow()).url).toBe('http://127.0.0.1:4999/mcp');
  });

  test('live lock with url prefers the advertised origin over the port', async () => {
    const lockWithUrl: ServerLockMetadata = { ...liveLock, url: 'http://localhost:4999' };
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => lockWithUrl,
      isAlive: (pid) => pid === lockWithUrl.pid,
      spawn: (() => {
        throw new Error('should not spawn');
      }) as never,
    });

    expect(url).toBe('http://localhost:4999/mcp');
  });

  test('live lock with an unusable url falls back to the port-derived origin', async () => {
    const lockWithBadUrl: ServerLockMetadata = { ...liveLock, url: 'not a url' };
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => lockWithBadUrl,
      isAlive: (pid) => pid === lockWithBadUrl.pid,
      spawn: (() => {
        throw new Error('should not spawn');
      }) as never,
    });

    expect(url).toBe('http://127.0.0.1:4123/mcp');
  });

  test('missing lock spawns openknowledge start and polls until a live port appears', async () => {
    const calls: Array<{
      cmd: string;
      args: readonly string[];
      cwd?: string;
      env?: NodeJS.ProcessEnv;
    }> = [];
    let pollCount = 0;

    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => {
        pollCount += 1;
        return pollCount >= 3 ? liveLock : null;
      },
      isAlive: () => true,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      spawn: ((
        cmd: string,
        args: readonly string[],
        opts: { cwd?: string; env?: NodeJS.ProcessEnv },
      ) => {
        calls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
        return { on: () => {}, unref: () => {} };
      }) as never,
      timeoutMs: 1000,
      pollIntervalMs: 1,
    });

    expect(url).toBe('http://127.0.0.1:4123/mcp');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.cmd).toBe(process.execPath);
    expect(calls[0]?.args.at(-1)).toBe('start');
    expect(calls[0]?.cwd).toBe(tmp);
    expect(calls[0]?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
  });

  test('an exited contender waits for the winning process to publish its port', async () => {
    let polls = 0;
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => (polls >= 3 ? liveLock : null),
      isAlive: () => true,
      sleep: async () => {
        polls += 1;
      },
      openErrorLog: () => 123,
      closeFd: () => {},
      spawn: (() => ({
        exitCode: START_OWNER_BUSY_EXIT_CODE,
        signalCode: null,
        on() {},
        unref() {},
      })) as never,
      timeoutMs: 1000,
    });
    expect(url).toBe('http://127.0.0.1:4123/mcp');
    expect(polls).toBe(3);
  });

  test('a fatal startup failure reports stderr without waiting for the startup deadline', async () => {
    let polls = 0;
    await expect(
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => null,
        sleep: async () => {
          polls += 1;
        },
        openErrorLog: () => 123,
        closeFd: () => {},
        readErrorLog: () => 'boot failed',
        spawn: (() => ({ exitCode: 1, signalCode: null, on() {}, unref() {} })) as never,
        timeoutMs: 120_000,
      }),
    ).rejects.toThrow('boot failed\nserver exited (code 1) before it started');
    expect(polls).toBe(1);
  });

  test('a failed start on Beta names openknowledge-beta start', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    const err: unknown = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => null,
      isAlive: () => false,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      readErrorLog: () => '',
      spawn: (() => ({ exitCode: 1, signalCode: null, on() {}, unref() {} })) as never,
    }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('server exited (code 1) before it started');
    expect((err as Error).message).toContain(
      'Run `openknowledge-beta start` in the target brain, then retry this tool.',
    );
  });

  test.each(['missing', 'overlong'])(
    'native spawn failure for a %s working directory teaches recovery',
    async (kind) => {
      const err: unknown = await resolveMcpHttpUrl({
        lockDir,
        projectDir: resolve(tmp, kind === 'missing' ? 'missing' : 'x'.repeat(32768)),
        authorityRegistryPath: resolve(fixture, 'authority.sqlite'),
        timeoutMs: 1000,
        pollIntervalMs: 1,
      }).catch((error: unknown) => error);

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('spawn failed:');
      expect((err as Error).message).toMatch(/ENOENT|ENAMETOOLONG/);
      expect((err as Error).message).toContain('Run `openknowledge start` in the target brain');
      expect((err as Error).message).toContain('then retry this tool');
      expect((err as Error).message).toContain('native file edits for OpenKnowledge content');
    },
  );

  test('valid port override bypasses discovery and targets the default loopback host', async () => {
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      portOverride: '6789',
      readLock: () => {
        throw new Error('should not read lock');
      },
      isAlive: () => false,
      spawn: (() => {
        throw new Error('should not spawn');
      }) as never,
    });

    expect(url).toBe('http://127.0.0.1:6789/mcp');
  });

  test('invalid port override rejects before spawn', async () => {
    await expect(
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        portOverride: 'not-a-port',
        spawn: (() => {
          throw new Error('should not spawn');
        }) as never,
      }),
    ).rejects.toThrow("invalid --port value 'not-a-port'");
  });

  test('sync spawn failure includes captured stderr', async () => {
    await expect(
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => null,
        isAlive: () => false,
        sleep: async () => {},
        openErrorLog: () => 123,
        closeFd: () => {},
        readErrorLog: () => 'boot failed loudly',
        spawn: (() => {
          throw new Error('spawn EACCES');
        }) as never,
        timeoutMs: 1000,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow('spawn failed: spawn EACCES stderr:\nboot failed loudly');
  });

  test('the default reader quotes only the current attempt', async () => {
    const stderrPath = resolve(okBrainLogsDir(tmp), SPAWN_ERROR_LOG);
    mkdirSync(okBrainLogsDir(tmp), { recursive: true });
    writeFileSync(
      stderrPath,
      `${formatSpawnAttemptHeader(new Date('2026-08-25T10:00:00.000Z'), 11)}EADDRINUSE from before\n` +
        `${formatSpawnAttemptHeader(new Date('2026-08-25T11:00:00.000Z'), 12)}the real cause\n`,
    );

    const err = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => null,
      isAlive: () => false,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      spawn: (() => {
        throw new Error('spawn EACCES');
      }) as never,
      timeoutMs: 1000,
      pollIntervalMs: 1,
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err?.message).toContain('the real cause');
    expect(err?.message).not.toContain('EADDRINUSE from before');
    expect(err?.message).not.toContain('spawn attempt');
  });

  test('the default reader bounds one huge attempt to a tail', async () => {
    const stderrPath = resolve(okBrainLogsDir(tmp), SPAWN_ERROR_LOG);
    mkdirSync(okBrainLogsDir(tmp), { recursive: true });
    const oldest = 'FIRST-LINE-MARKER\n';
    writeFileSync(
      stderrPath,
      `${formatSpawnAttemptHeader(new Date('2026-08-25T11:00:00.000Z'), 12)}${oldest}${'x'.repeat(20_000)}`,
    );

    const err = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => null,
      isAlive: () => false,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      spawn: (() => {
        throw new Error('spawn EACCES');
      }) as never,
      timeoutMs: 1000,
      pollIntervalMs: 1,
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err?.message).not.toContain('FIRST-LINE-MARKER');
    expect(err?.message).toContain('…');
    expect(err?.message.length).toBeLessThan(9_000);
  });

  test('async spawn failure includes captured stderr', async () => {
    let errorHandler: ((err: Error) => void) | undefined;

    await expect(
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => null,
        isAlive: () => false,
        sleep: async () => {
          errorHandler?.(new Error('spawn ENOENT'));
        },
        openErrorLog: () => 123,
        closeFd: () => {},
        readErrorLog: () => 'binary missing',
        spawn: (() => ({
          on: (event: string, cb: (err: Error) => void) => {
            if (event === 'error') errorHandler = cb;
          },
          unref: () => {},
        })) as never,
        timeoutMs: 1000,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow('spawn failed: spawn ENOENT stderr:\nbinary missing');
  });

  test('spawn timeout includes captured stderr', async () => {
    await expect(
      resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => null,
        isAlive: () => false,
        sleep: async () => {},
        openErrorLog: () => 123,
        closeFd: () => {},
        readErrorLog: () => 'still starting',
        spawn: (() => ({ on: () => {}, unref: () => {} })) as never,
        timeoutMs: 1,
        pollIntervalMs: 1,
      }),
    ).rejects.toThrow('server did not start within 1ms stderr:\nstill starting');
  });

  test('a server that exits before starting fails at once, leading with its own refusal', async () => {
    const refusal =
      'server.lock, left by an older OpenKnowledge server, names a process that is still running (pid 4242). If process 4242 is an OpenKnowledge server, stop it with `kill 4242` and start again.';
    const err = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => null,
      isAlive: () => false,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      readErrorLog: () => refusal,
      spawn: (() => ({ exitCode: 1, signalCode: null, on: () => {}, unref: () => {} })) as never,
      timeoutMs: 60_000,
      pollIntervalMs: 1,
    }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err?.message.startsWith(refusal)).toBe(true);
    expect(err?.message).not.toContain('did not start within');
  });

  function exitingSpawn(code: number) {
    return (() => ({ exitCode: code, signalCode: null, on: () => {}, unref: () => {} })) as never;
  }

  test('a non-zero exit loses to a lock that goes live, so a second client joins the running server', async () => {
    let reads = 0;
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => (reads++ === 0 ? null : liveLock),
      isAlive: (pid) => pid === liveLock.pid,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      readErrorLog: () => 'another server already holds server.lock',
      spawn: exitingSpawn(1),
      timeoutMs: 60_000,
      pollIntervalMs: 1,
    });

    expect(url).toMatch(/:4123\/mcp$/);
  });

  test('an exit with code 0 and no lock yet keeps polling until the lock is live', async () => {
    let reads = 0;
    const { url } = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      readLock: () => (reads++ < 4 ? null : liveLock),
      isAlive: (pid) => pid === liveLock.pid,
      sleep: async () => {},
      openErrorLog: () => 123,
      closeFd: () => {},
      readErrorLog: () => '',
      spawn: exitingSpawn(0),
      timeoutMs: 60_000,
      pollIntervalMs: 1,
    });

    expect(url).toMatch(/:4123\/mcp$/);
    expect(reads).toBe(5);
  });

  const tokenCases = [
    { capabilities: ['http', 'ws', V1_BRAIN_FAMILIES_CAPABILITY], v1ProjectFamilies: true },
    { capabilities: ['http', 'ws', 'v1-project-families'], v1ProjectFamilies: false },
    { capabilities: ['http', 'ws'], v1ProjectFamilies: false },
    { capabilities: undefined, v1ProjectFamilies: false },
  ];

  test.each(tokenCases)(
    'a live lock with capabilities $capabilities resolves v1ProjectFamilies $v1ProjectFamilies',
    async ({ capabilities, v1ProjectFamilies }) => {
      const lock: ServerLockMetadata = { ...liveLock, capabilities };
      const endpoint = await resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => lock,
        isAlive: (pid) => pid === lock.pid,
        spawn: (() => {
          throw new Error('should not spawn');
        }) as never,
      });

      expect(endpoint).toEqual({ url: 'http://127.0.0.1:4123/mcp', v1ProjectFamilies });
    },
  );

  test.each(tokenCases)(
    'the lock that replaces a draining predecessor with capabilities $capabilities resolves v1ProjectFamilies $v1ProjectFamilies',
    async ({ capabilities, v1ProjectFamilies }) => {
      const drainingLock: ServerLockMetadata = {
        ...liveLock,
        draining: true,
        capabilities: ['http', 'ws', V1_BRAIN_FAMILIES_CAPABILITY],
      };
      const freshLock: ServerLockMetadata = { ...liveLock, pid: 5678, port: 4999, capabilities };
      let reads = 0;
      const endpoint = await resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => {
          reads += 1;
          return reads <= 2 ? drainingLock : freshLock;
        },
        isAlive: () => true,
        sleep: async () => {},
        spawn: (() => {
          throw new Error('should not spawn');
        }) as never,
        timeoutMs: 1000,
        pollIntervalMs: 1,
      });

      expect(endpoint).toEqual({ url: 'http://127.0.0.1:4999/mcp', v1ProjectFamilies });
    },
  );

  test.each(tokenCases)(
    'the lock a spawned server publishes with capabilities $capabilities resolves v1ProjectFamilies $v1ProjectFamilies',
    async ({ capabilities, v1ProjectFamilies }) => {
      const lock: ServerLockMetadata = { ...liveLock, capabilities };
      let reads = 0;
      const endpoint = await resolveMcpHttpUrl({
        lockDir,
        projectDir: tmp,
        readLock: () => (reads++ < 2 ? null : lock),
        isAlive: (pid) => pid === lock.pid,
        sleep: async () => {},
        openErrorLog: () => 123,
        closeFd: () => {},
        spawn: (() => ({ on: () => {}, unref: () => {} })) as never,
        timeoutMs: 1000,
        pollIntervalMs: 1,
      });

      expect(endpoint).toEqual({ url: 'http://127.0.0.1:4123/mcp', v1ProjectFamilies });
      expect(reads).toBe(3);
    },
  );

  test('a port override reads no lock, so it resolves without v1ProjectFamilies', async () => {
    const endpoint = await resolveMcpHttpUrl({
      lockDir,
      projectDir: tmp,
      portOverride: '6789',
      readLock: () => {
        throw new Error('should not read lock');
      },
    });

    expect(endpoint).toEqual({ url: 'http://127.0.0.1:6789/mcp', v1ProjectFamilies: false });
  });

  test('spawn timeout env parser accepts positive integers only', () => {
    expect(parseSpawnTimeoutEnv(undefined)).toBeUndefined();
    expect(parseSpawnTimeoutEnv('')).toBeUndefined();
    expect(parseSpawnTimeoutEnv('0')).toBeUndefined();
    expect(parseSpawnTimeoutEnv('-1')).toBeUndefined();
    expect(parseSpawnTimeoutEnv('abc')).toBeUndefined();
    expect(parseSpawnTimeoutEnv('2500')).toBe(2500);
  });
});

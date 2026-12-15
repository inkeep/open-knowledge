import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ProcessLockMetadata, stopProcessCommand } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { outsideTempDir } from '../../../../../test-support/temp-dir.test-helper.ts';
import {
  HOLDER_PID,
  HOLDER_PORT,
  type HolderIdentity,
  inspectHolderLock,
  unconfirmedHolderText,
} from '../lock-holder-identity.test-helper.ts';
import type { LockState } from '../lock-state.ts';
import { makeServerLockCheck } from './server-lock.ts';

let tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

function makeBrain(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-health-lock-'));
  tmpDirs.push(dir);
  return dir;
}

function makeBrainWithLockDir(): string {
  const dir = makeBrain();
  mkdirSync(join(dir, '.openknowledge', 'local'), { recursive: true });
  return dir;
}

function makeLockMeta(overrides: Partial<ProcessLockMetadata> = {}): ProcessLockMetadata {
  return {
    pid: 1234,
    hostname: 'this-host',
    port: 5173,
    startedAt: '2026-05-27T10:00:00.000Z',
    worktreeRoot: '/tmp/whatever',
    ...overrides,
  };
}

describe('server-lock check', () => {
  test('passes when no .openknowledge/local directory exists', async () => {
    const cwd = makeBrain();
    const def = makeServerLockCheck();
    const result = await def.run({ cwd });
    expect(result.status).toBe('pass');
    expect(result.summary).toContain('no server lock');
  });

  test('passes when .openknowledge/local exists but no server.lock', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({ status: 'missing', lockPath: '' }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('pass');
    expect(result.summary).toContain('no server holding the lock');
  });

  test('fails when a live server holds the lock', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'alive',
        lockPath: '/x/server.lock',
        lock: makeLockMeta(),
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('pid 1234');
    expect(result.summary).toContain('on this host');
    expect(result.remediation).toContain('confirm that it is an OpenKnowledge server');
    expect(result.detail).toContain('port: 5173');
  });

  test('warns on foreign-host', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'foreign-host',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ hostname: 'other-host' }),
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('other-host');
    expect(result.remediation).toContain('owning machine');
  });

  test('a lock with another machine ID from this host is not called a foreign host and names the account and home folder remedies', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'foreign-host',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({
          hostname: hostname(),
          machineId: '6f1c2d4e-0000-4000-8000-000000000000',
        }),
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(outsideTempDir(result.summary)).not.toContain('foreign host');
    expect(result.summary).toContain('records a machine ID different from the one in');
    expect(result.remediation).not.toMatch(/^Cannot verify shutdown/);
    expect(result.remediation).toContain(
      'If the server was started on this machine from another account, stop it as that account while it is running (`openknowledge stop <brain>` for a brain the app runs, Ctrl+C where `openknowledge start` runs, or, for a server an AI tool started, ending its process (left alone, it stops 30 minutes after its last client disconnects)); once it has exited, the next server started from that account replaces the lock.',
    );
    expect(result.remediation).toMatch(/with `(HOME|USERPROFILE)` set to that folder/);
  });

  test('warns on dead-pid', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'dead-pid',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ pid: 999999 }),
        text: '',
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('999999');
    expect(result.remediation).toContain('replaces a stale lock when it next starts');
  });

  test('warns on a lock whose pid now belongs to another process', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'reused-pid',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ pid: 4242 }),
        text: '',
      }),
    });
    const result = await def.run({ cwd });
    expect(result).toEqual({
      name: 'server-lock',
      status: 'warn',
      summary: 'stale lock; recorded pid 4242 now belongs to another process',
      remediation: "Nothing to do: the brain's server replaces a stale lock when it next starts.",
      detail: 'lockPath: /x/server.lock',
    });
  });

  test('warns on corrupt lockfile', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'corrupt',
        lockPath: '/x/server.lock',
        text: '{',
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('corrupt');
    expect(result.remediation).toContain('Delete');
  });
});

test('reports a read failure with access guidance rather than suggesting deletion', async () => {
  const cwd = makeBrainWithLockDir();
  const result = await makeServerLockCheck({
    inspect: () => ({ status: 'read-error', lockPath: '/x/server.lock', error: 'EACCES' }),
  }).run({ cwd });
  expect(result.status).toBe('fail');
  expect(result.remediation).toContain('Restore file and parent-directory access');
  expect(result.detail).toContain('EACCES');
});

describe('server-lock remediation names the running channel CLI', () => {
  afterEach(() => vi.unstubAllEnvs());

  test.each([
    ['stable', 'openknowledge'],
    ['beta', 'openknowledge-beta'],
  ])(
    '%s: a live lock gets confirm-first kill advice and a stale lock needs nothing',
    async (channel) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const remediationFor = async (state: LockState) =>
        (
          await makeServerLockCheck({ inspect: () => state }).run({
            cwd: makeBrainWithLockDir(),
          })
        ).remediation;
      expect(
        await remediationFor({ status: 'alive', lockPath: '/x/server.lock', lock: makeLockMeta() }),
      ).toBe(
        `Stop the other OpenKnowledge process. Before ending process ${makeLockMeta().pid} yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(makeLockMeta().pid)}\`.`,
      );
      expect(
        await remediationFor({
          status: 'dead-pid',
          lockPath: '/x/server.lock',
          lock: makeLockMeta({ pid: 999999 }),
          text: '',
        }),
      ).toBe("Nothing to do: the brain's server replaces a stale lock when it next starts.");
      expect(
        await remediationFor({
          status: 'reused-pid',
          lockPath: '/x/server.lock',
          lock: makeLockMeta({ pid: 999999 }),
          text: '',
        }),
      ).toBe("Nothing to do: the brain's server replaces a stale lock when it next starts.");
    },
  );
});

describe('server-lock check over a live holder whose identity cannot be confirmed', () => {
  async function checkFor(identity: HolderIdentity) {
    const cwd = makeBrainWithLockDir();
    const lockPath = join(cwd, '.openknowledge', 'local', 'server.lock');
    const result = await makeServerLockCheck({
      inspect: (lockDir) => inspectHolderLock(lockDir, identity),
    }).run({ cwd });
    return { lockPath, result };
  }

  test('a confirmed holder gets confirm-first kill advice', async () => {
    const { lockPath, result } = await checkFor('confirmed');
    expect(result).toEqual({
      name: 'server-lock',
      status: 'fail',
      summary: `server lock held by pid ${HOLDER_PID} on this host`,
      remediation: `Stop the other OpenKnowledge process. Before ending process ${HOLDER_PID} yourself, confirm that it is an OpenKnowledge server. Then run: \`${stopProcessCommand(HOLDER_PID)}\`.`,
      detail: `lockPath: ${lockPath}; port: ${HOLDER_PORT}; started: 2026-04-16T00:00:00Z`,
    });
  });

  test.each([
    ['unreadable', 'process-start-unreadable'],
    ['mismatch', 'process-start-mismatch'],
  ] as const)(
    'a %s holder names %s and how to confirm the process',
    async (identity, identityCause) => {
      const { lockPath, result } = await checkFor(identity);
      expect(result).toEqual({
        name: 'server-lock',
        status: 'fail',
        summary: `server lock held by pid ${HOLDER_PID} on this host, whose identity is unconfirmed`,
        remediation:
          `${unconfirmedHolderText(identity, lockPath)} ` +
          `Once you have confirmed no OpenKnowledge server is running for this brain, remove ${lockPath}.`,
        detail: `lockPath: ${lockPath}; port: ${HOLDER_PORT}; started: 2026-04-16T00:00:00Z; identityCause: ${identityCause}`,
      });
    },
  );
});

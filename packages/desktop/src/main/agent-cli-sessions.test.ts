import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type CloudTokenResult,
  readCloudSignInFile,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDirBestEffort } from '../../tests/support/temp-dir-cleanup.test-helper.ts';
import type { AgentCliSession } from '../shared/agent-host.ts';
import { terminalSignInPrefix } from '../utility/agent-host/thread-sign-in.ts';
import { createAgentCliSessions } from './agent-cli-sessions.ts';
import type { AgentWindowBrain } from './agents/agent-brain.ts';

const BRAIN: AgentWindowBrain = {
  identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: 'brn_1' },
  name: 'Team Notes',
  folder: null,
  cloudOrigin: undefined,
};

async function brainState() {
  const stateDir = await mkdtemp(join(tmpdir(), 'ok-agent-cli-sessions-'));
  onTestFinished(() => removeTempDirBestEffort(stateDir));
  return stateDir;
}

const RESOURCE = 'https://app.example.com/v1/mcp';
const SIGN_IN_PREFIX = terminalSignInPrefix('/ok-home');

function appRun(
  stateDir: string,
  signIn: { readonly root?: string; readonly requestToken?: () => Promise<CloudTokenResult> } = {},
) {
  const warnings: Record<string, unknown>[] = [];
  const sessions = createAgentCliSessions({
    platform: 'darwin',
    stateDirOf: () => stateDir,
    resourceOf: () => (signIn.root === undefined ? undefined : RESOURCE),
    mcpOf: () => ({ command: '/ok/cli/bin/ok.sh', args: ['mcp'] }),
    signIn: { prefix: SIGN_IN_PREFIX, ...signIn },
    log: { warn: (fields) => warnings.push(fields) },
  });
  return { sessions, warnings };
}

async function preparedSession(run: ReturnType<typeof appRun>): Promise<AgentCliSession> {
  const session = await run.sessions.open(BRAIN);
  await mkdir(join(session.folder, 'scratch'), { recursive: true });
  await writeFile(join(session.folder, 'scratch', 'notes.md'), 'made by the CLI');
  return session;
}

describe('agent CLI session folders', () => {
  test("a session opens only once the brain's leftover session folders are gone, the sweep runs once per app run, and no session of this run is swept", async () => {
    const stateDir = await brainState();
    const leftover = join(stateDir, 'terminal-sessions', randomUUID());
    await mkdir(join(leftover, 'scratch'), { recursive: true });
    const run = appRun(stateDir);

    const [first, second] = await Promise.all([run.sessions.open(BRAIN), run.sessions.open(BRAIN)]);
    expect(existsSync(leftover)).toBe(false);

    await mkdir(join(first.folder, 'scratch'), { recursive: true });
    await run.sessions.clearLeftovers(BRAIN);
    const third = await run.sessions.open(BRAIN);

    expect(existsSync(join(first.folder, 'scratch'))).toBe(true);
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(run.warnings).toEqual([]);
  });

  test("a session folder whose shell was only assumed to end stays, and the next app run's first sweep of the brain removes it", async () => {
    const stateDir = await brainState();
    const first = appRun(stateDir);
    const session = await preparedSession(first);

    first.sessions.ended({
      windowId: 1,
      ptyId: 'pty-1',
      shellEnd: 'assumed',
      agentSession: session,
    });
    await first.sessions.settled();

    expect(existsSync(join(session.folder, 'scratch', 'notes.md'))).toBe(true);
    expect(first.warnings).toEqual([
      expect.objectContaining({ event: 'terminal-session-folder-kept', folder: session.folder }),
    ]);

    await appRun(stateDir).sessions.clearLeftovers(BRAIN);

    expect(existsSync(session.folder)).toBe(false);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    "a session folder that cannot be removed when its terminal ends is logged, the end still settles, and the next app run's sweep removes it",
    async () => {
      const stateDir = await brainState();
      const run = appRun(stateDir);
      const session = await preparedSession(run);
      const sessionsFolder = join(stateDir, 'terminal-sessions');
      await chmod(sessionsFolder, 0o500);
      onTestFinished(() => chmod(sessionsFolder, 0o700));

      run.sessions.ended({
        windowId: 1,
        ptyId: 'pty-1',
        shellEnd: 'observed',
        agentSession: session,
      });
      await run.sessions.settled();

      expect(existsSync(join(session.folder, 'scratch', 'notes.md'))).toBe(true);
      expect(run.warnings).toEqual([
        expect.objectContaining({
          event: 'terminal-session-folder-not-removed',
          folder: session.folder,
        }),
      ]);

      await chmod(sessionsFolder, 0o700);
      await appRun(stateDir).sessions.clearLeftovers(BRAIN);

      expect(existsSync(session.folder)).toBe(false);
    },
  );

  test('a terminal sessions folder that cannot be listed is logged and the first terminal of the brain still starts', async () => {
    const stateDir = await brainState();
    await writeFile(join(stateDir, 'terminal-sessions'), 'a file where the folder belongs');
    const run = appRun(stateDir);

    const session = await run.sessions.open(BRAIN);

    expect(session.folder).toBe(join(stateDir, 'terminal-sessions', session.id));
    expect(run.warnings).toEqual([
      expect.objectContaining({
        event: 'terminal-session-leftovers-unread',
        folder: join(stateDir, 'terminal-sessions'),
      }),
    ]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a sign-in folder that cannot be removed when its terminal ends is logged with its session, and the end still settles',
    async () => {
      const stateDir = await brainState();
      const root = await brainState();
      const requestToken = async (): Promise<CloudTokenResult> => ({
        kind: 'token',
        token: 'token-1',
        expiresAt: Date.now() + 600_000,
      });
      const run = appRun(stateDir, { root, requestToken });
      const session = await run.sessions.open(BRAIN);
      const file = (await run.sessions.signIn(session, BRAIN)) ?? '';
      expect(readCloudSignInFile(file, RESOURCE)?.token).toBe('token-1');
      await chmod(root, 0o500);
      onTestFinished(() => chmod(root, 0o700));

      run.sessions.ended({
        windowId: 1,
        ptyId: 'pty-1',
        shellEnd: 'observed',
        agentSession: session,
      });

      await expect(run.sessions.settled()).resolves.toBeUndefined();
      expect(existsSync(dirname(file))).toBe(true);
      expect(run.warnings).toContainEqual(
        expect.objectContaining({
          event: 'terminal-sign-in-file-not-removed',
          terminalSessionId: session.id,
        }),
      );
    },
  );

  test.skipIf(process.platform === 'win32')(
    "a sign-in file whose terminal was only assumed to end stays and is refreshed no more, and the next app run's first sign-in file removes it",
    async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const stateDir = await brainState();
      const root = await brainState();
      let fetches = 0;
      const requestToken = async (): Promise<CloudTokenResult> => {
        fetches += 1;
        return { kind: 'token', token: `token-${fetches}`, expiresAt: Date.now() + 600_000 };
      };
      const first = appRun(stateDir, { root, requestToken });
      const session = await first.sessions.open(BRAIN);
      const file = (await first.sessions.signIn(session, BRAIN)) ?? '';
      expect(readCloudSignInFile(file, RESOURCE)?.token).toBe('token-1');

      first.sessions.ended({
        windowId: 1,
        ptyId: 'pty-1',
        shellEnd: 'assumed',
        agentSession: session,
      });
      await first.sessions.settled();
      await vi.advanceTimersByTimeAsync(3_600_000);

      expect(fetches).toBe(1);
      expect(readCloudSignInFile(file, RESOURCE)?.token).toBe('token-1');

      const next = appRun(stateDir, { root, requestToken });
      const nextFile = (await next.sessions.signIn(await next.sessions.open(BRAIN), BRAIN)) ?? '';

      expect(await readdir(root)).toEqual([dirname(nextFile).slice(root.length + 1)]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'at quit, the sign-in folder of a session never handed to a terminal is gone once the sessions settle, and a sign-in file kept because its terminal was only assumed to end stays',
    async () => {
      const stateDir = await brainState();
      const root = await brainState();
      let fetches = 0;
      const requestToken = async (): Promise<CloudTokenResult> => {
        fetches += 1;
        return { kind: 'token', token: `token-${fetches}`, expiresAt: Date.now() + 600_000 };
      };
      const run = appRun(stateDir, { root, requestToken });
      const assumed = await run.sessions.open(BRAIN);
      const keptFile = (await run.sessions.signIn(assumed, BRAIN)) ?? '';
      run.sessions.ended({
        windowId: 1,
        ptyId: 'pty-1',
        shellEnd: 'assumed',
        agentSession: assumed,
      });
      const unclaimed = await run.sessions.open(BRAIN);
      const unclaimedFile = (await run.sessions.signIn(unclaimed, BRAIN)) ?? '';
      expect(readCloudSignInFile(unclaimedFile, RESOURCE)?.token).toBe('token-2');

      run.sessions.endSignInsAtQuit();
      await run.sessions.settled();

      expect(existsSync(dirname(unclaimedFile))).toBe(false);
      expect(readCloudSignInFile(keptFile, RESOURCE)?.token).toBe('token-1');
    },
  );
});

import { existsSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { removeTempDirBestEffort } from '../../tests/support/temp-dir-cleanup.test-helper.ts';
import {
  holdNextSignInWrite,
  removalsOf,
} from '../utility/agent-host/held-sign-in-writes.test-helper.ts';
import { terminalSignInPrefix } from '../utility/agent-host/thread-sign-in.ts';
import { createAgentCliSessions } from './agent-cli-sessions.ts';
import type { AgentWindowBrain } from './agents/agent-brain.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const { withHeldSignInWrites } = await import(
    '../utility/agent-host/held-sign-in-writes.test-helper.ts'
  );
  return withHeldSignInWrites(await importOriginal<typeof import('node:fs/promises')>());
});

vi.mock('@inkeep/openknowledge', () => ({ probeOwnManagedEditorMcpEntry: () => null }));

const BRAIN: AgentWindowBrain = {
  identity: { kind: 'cloud', workspaceId: 'wsp_1', projectId: 'brn_1' },
  name: 'Team Notes',
  folder: null,
  cloudOrigin: undefined,
};

const RESOURCE = 'https://app.example.com/v1/mcp';

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-agent-cli-quit-'));
  onTestFinished(() => removeTempDirBestEffort(dir));
  return dir;
}

test.skipIf(process.platform === 'win32')(
  'at quit, the sessions settle only after a sign-in file being written has landed, and its folder is gone',
  async () => {
    const stateDir = await tempDir();
    const root = await tempDir();
    const write = holdNextSignInWrite(root);
    const warnings: Record<string, unknown>[] = [];
    const sessions = createAgentCliSessions({
      platform: 'darwin',
      stateDirOf: () => stateDir,
      resourceOf: () => RESOURCE,
      mcpOf: () => ({ command: '/ok/cli/bin/ok.sh', args: ['mcp'] }),
      signIn: {
        prefix: terminalSignInPrefix('/ok-home'),
        root,
        launchWaitMs: 0,
        requestToken: async () => ({ kind: 'token', token: 't', expiresAt: Date.now() + 600_000 }),
      },
      log: { warn: (fields) => warnings.push(fields) },
    });
    const session = await sessions.open(BRAIN);
    const folder = dirname((await sessions.signIn(session, BRAIN)) ?? '');
    expect(dirname(await write.arrived)).toBe(folder);

    sessions.endSignInsAtQuit();
    const settling = sessions.settled();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const removalsWhileWriting = removalsOf(folder);
    write.release();
    await settling;

    expect(removalsWhileWriting).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(warnings).toEqual([]);
  },
);

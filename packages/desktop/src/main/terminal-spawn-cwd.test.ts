import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { mintTerminalSessionId, terminalSessionFolder } from '../shared/agent-host.ts';
import { agentBrainFor } from './agents/agent-brain.ts';
import { resolveTerminalSpawnCwd } from './terminal-spawn-cwd';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-terminal-spawn-cwd-'));
  roots.push(root);
  return root;
}

describe('resolveTerminalSpawnCwd', () => {
  test('a saved folder that still exists is where the shell starts', async () => {
    const folder = join(scratch(), 'drafts');
    mkdirSync(folder);
    expect(await resolveTerminalSpawnCwd(folder, { home: scratch() })).toBe(folder);
  });

  test('a folder that was deleted, became a file, or was never absolute falls back to the default, and says why', async () => {
    const root = scratch();
    const file = join(root, 'notes.md');
    writeFileSync(file, '# notes');
    for (const requested of [join(root, 'gone'), file, join(file, 'inside'), 'drafts']) {
      const rejections: string[] = [];
      expect(
        await resolveTerminalSpawnCwd(requested, {
          home: root,
          warn: (rejection) => rejections.push(rejection.code),
        }),
        requested,
      ).toBeUndefined();
      expect(rejections, requested).toHaveLength(1);
    }
    expect(await resolveTerminalSpawnCwd(undefined, { home: root })).toBeUndefined();
  });

  test("a saved folder inside a Cloud brain's terminal sessions folder is never where a shell starts, whether it is still there or was removed, and that is no rejection to report", async () => {
    const home = scratch();
    const { stateDir } = agentBrainFor({
      home,
      cliPath: '/Applications/OpenKnowledge.app/ok',
      cliCommand: '/Applications/OpenKnowledge.app/open-knowledge-cloud',
      cliCommandName: 'open-knowledge-cloud',
      name: 'Team Notes',
      project: {
        kind: 'cloud',
        workspaceId: 'wsp_01jd8x9k2m3n4p5q6r7s8t9v0w',
        projectId: 'brn_01jd8x9k2m3n4p5q6r7s8t9v1a',
      },
      syncedFolder: null,
    });
    const kept = join(terminalSessionFolder({ stateDir }, mintTerminalSessionId()), 'scratch');
    mkdirSync(join(kept, 'drafts'), { recursive: true });
    const keptByThePerson = join(stateDir, 'terminal-sessions', 'kept by the person');
    mkdirSync(keptByThePerson);
    const removed = join(terminalSessionFolder({ stateDir }, mintTerminalSessionId()), 'scratch');
    const beside = join(stateDir, 'notes');
    mkdirSync(beside);

    const rejections: string[] = [];
    const warn = (rejection: { code: string }) => rejections.push(rejection.code);
    for (const requested of [
      kept,
      join(kept, 'drafts'),
      join(stateDir, 'terminal-sessions'),
      keptByThePerson,
      removed,
    ]) {
      expect(await resolveTerminalSpawnCwd(requested, { home, warn }), requested).toBeUndefined();
    }
    expect(rejections).toEqual([]);
    expect(await resolveTerminalSpawnCwd(beside, { home, warn })).toBe(beside);
  });
});

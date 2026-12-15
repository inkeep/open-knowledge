import { describe, expect, it } from 'vitest';
import { deriveConnectionStatus } from './connection-status.ts';
import { type AgentId, satisfierId } from './ids.ts';
import type { HostSnapshot, SatisfierProbe } from './snapshot.ts';

const REACHABLE: SatisfierProbe = { state: 'satisfied', strictness: ['command_functional'] };
const INSTALLED: SatisfierProbe = { state: 'satisfied', strictness: ['reclaim_permissive'] };
const MCP_ENTRY: SatisfierProbe = {
  state: 'satisfied',
  strictness: ['reclaim_permissive', 'pre_approval_exact'],
};

const cli = (agent: AgentId) =>
  satisfierId({ agent, piece: 'cli', scope: 'user', kind: 'cli-route' });
const projectSkill = (agent: AgentId) =>
  satisfierId({ agent, piece: 'skill', scope: 'project', kind: 'skill-bundle-copy' });
const userSkill = (agent: AgentId) =>
  satisfierId({ agent, piece: 'skill', scope: 'user', kind: 'skill-bundle-copy' });
const userMcp = (agent: AgentId) =>
  satisfierId({ agent, piece: 'mcp', scope: 'user', kind: 'config-entry' });
const projectMcp = (agent: AgentId) =>
  satisfierId({ agent, piece: 'mcp', scope: 'project', kind: 'config-entry' });

function hostSnapshot(agent: AgentId, entries: Record<string, SatisfierProbe>): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: {
        [projectMcp(agent)]: { state: 'absent' },
        [userMcp(agent)]: { state: 'absent' },
        [projectSkill(agent)]: { state: 'absent' },
        [userSkill(agent)]: { state: 'absent' },
        ...entries,
      },
    },
    detection: { detected: [agent], probed: true },
  };
}

const status = (agentId: AgentId, entries: Record<string, SatisfierProbe>) =>
  deriveConnectionStatus({
    agentId,
    mode: 'external',
    snapshot: hostSnapshot(agentId, entries),
  });

describe('connection status: the terminal command plus the global skill', () => {
  it.each(['claude', 'codex', 'cursor', 'copilot', 'opencode', 'pi'] as const)(
    'reads connected for %s on the terminal command plus the global skill, in both outside modes',
    (agent) => {
      const entries = { [cli(agent)]: REACHABLE, [userSkill(agent)]: INSTALLED };
      for (const mode of ['external', 'terminal'] as const) {
        expect(
          deriveConnectionStatus({
            agentId: agent,
            mode,
            snapshot: hostSnapshot(agent, entries),
          }),
        ).toBe('connected');
      }
    },
  );

  it('does not count a project skill as the skill', () => {
    expect(status('codex', { [cli('codex')]: REACHABLE, [projectSkill('codex')]: INSTALLED })).toBe(
      'not-connected',
    );
  });

  it('reads not set up for the CLI alone, the skill alone, or nothing', () => {
    expect(status('codex', { [cli('codex')]: REACHABLE })).toBe('not-connected');
    expect(
      status('codex', { [cli('codex')]: { state: 'absent' }, [userSkill('codex')]: INSTALLED }),
    ).toBe('not-connected');
    expect(status('codex', { [cli('codex')]: { state: 'absent' } })).toBe('not-connected');
  });

  it('counts the user skill with the terminal command, with no project setup', () => {
    expect(status('claude', { [cli('claude')]: REACHABLE, [userSkill('claude')]: INSTALLED })).toBe(
      'connected',
    );
    expect(
      status('claude', { [cli('claude')]: { state: 'absent' }, [userSkill('claude')]: INSTALLED }),
    ).toBe('not-connected');
  });

  it('needs a functional command probe, not just a command on disk', () => {
    expect(
      status('codex', { [cli('codex')]: { state: 'satisfied' }, [userSkill('codex')]: INSTALLED }),
    ).toBe('not-connected');
  });

  it('keeps any OK MCP entry connected without the terminal command', () => {
    for (const entry of [userMcp('cursor'), projectMcp('cursor')]) {
      expect(status('cursor', { [cli('cursor')]: { state: 'absent' }, [entry]: MCP_ENTRY })).toBe(
        'connected',
      );
    }
  });
});

describe('connection status when a probe could not answer', () => {
  const unanswered = (agent: AgentId) => ({ [projectMcp(agent)]: { state: 'unprobed' } as const });

  it.each(['external', 'terminal'] as const)(
    'reads not set up in %s mode rather than an unknown status',
    (mode) => {
      expect(
        deriveConnectionStatus({
          agentId: 'claude',
          mode,
          snapshot: hostSnapshot('claude', unanswered('claude')),
        }),
      ).toBe('not-connected');
    },
  );

  it('keeps the unknown status while the snapshot is still loading', () => {
    expect(
      deriveConnectionStatus({
        agentId: 'claude',
        mode: 'terminal',
        snapshot: null,
        detected: true,
      }),
    ).toBe('no-status');
  });
});

describe("Pi's native global MCP", () => {
  const piGlobal = {
    'pi/mcp/project/managed-file': { state: 'absent' },
    [userMcp('pi')]: MCP_ENTRY,
  } as const;

  it.each(['external', 'terminal'] as const)('reads connected in %s mode', (mode) => {
    expect(
      deriveConnectionStatus({
        agentId: 'pi',
        mode,
        snapshot: hostSnapshot('pi', piGlobal),
      }),
    ).toBe('connected');
  });
});

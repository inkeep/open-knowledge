import type { AppliedStep, HostSnapshot, SatisfierProbe } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  type AgentStatusChange,
  agentRemovals,
  createAgentStatusChangeLog,
} from './agent-status-change-log.ts';

const REACHABLE: SatisfierProbe = { state: 'satisfied', strictness: ['command_functional'] };
const INSTALLED: SatisfierProbe = { state: 'satisfied', strictness: ['reclaim_permissive'] };

function snapshot(satisfiers: Record<string, SatisfierProbe>): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: {
        'codex/mcp/user/config-entry': { state: 'absent' },
        'codex/mcp/project/config-entry': { state: 'absent' },
        'claude/mcp/user/config-entry': { state: 'absent' },
        'claude/mcp/project/config-entry': { state: 'absent' },
        ...satisfiers,
      },
    },
    detection: { detected: ['codex', 'claude'], probed: true },
  };
}

const NOTHING = snapshot({ 'codex/cli/user/cli-route': REACHABLE });
const CODEX_SKILL = snapshot({
  'codex/cli/user/cli-route': REACHABLE,
  'codex/skill/user/skill-bundle-copy': INSTALLED,
});

function recorder() {
  const changes: AgentStatusChange[] = [];
  const observe = createAgentStatusChangeLog({ emit: (change) => changes.push(change) });
  return { changes, observe };
}

describe('agent.status_changed', () => {
  test('logs the tool whose status moved between two snapshots, from and to', () => {
    const { changes, observe } = recorder();

    observe('/project', NOTHING);
    observe('/project', CODEX_SKILL);

    expect(changes).toEqual([
      { event: 'agent.status_changed', tool: 'codex', from: 'not-connected', to: 'connected' },
    ]);
  });

  test('logs nothing for a first look or an unchanged status', () => {
    const { changes, observe } = recorder();

    observe('/project', CODEX_SKILL);
    observe('/project', CODEX_SKILL);

    expect(changes).toEqual([]);
  });

  test('compares a project only with its own earlier snapshot', () => {
    const { changes, observe } = recorder();

    observe('/a', NOTHING);
    observe('/b', CODEX_SKILL);
    observe('/a', NOTHING);

    expect(changes).toEqual([]);
  });
});

describe('agent.removed', () => {
  function step(
    satisfierId: string,
    action: AppliedStep['action'],
    errorId?: AppliedStep['errorId'],
  ): AppliedStep {
    const [agentId, piece, scope, kind] = satisfierId.split('/');
    return {
      satisfierId,
      agentId,
      piece,
      scope,
      kind,
      desired: 'absent',
      action,
      ...(errorId === undefined ? {} : { errorId }),
    } as AppliedStep;
  }

  test('names each tool once with the pieces an apply actually removed', () => {
    expect(
      agentRemovals({
        actions: [
          step('codex/skill/project/skill-bundle-copy', 'removed'),
          step('claude/mcp/user/config-entry', 'removed'),
          step('codex/mcp/user/config-entry', 'removed'),
          step('codex/skill/user/skill-bundle-copy', 'skipped_foreign', 'foreign-artifact'),
          step('claude/skill/project/skill-bundle-copy', 'written'),
        ],
        conflicts: [],
        withheld: [],
      }),
    ).toEqual([
      { event: 'agent.removed', tool: 'codex', pieces: ['skill/project', 'mcp/user'] },
      { event: 'agent.removed', tool: 'claude', pieces: ['mcp/user'] },
    ]);
  });
});

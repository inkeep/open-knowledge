import {
  EMPTY_DETECTION_SNAPSHOT,
  type HostSnapshot,
  type PlannedStep,
  type ProbeSnapshot,
  type SatisfierId,
  type StepExecutor,
  type SurfaceState,
} from '@inkeep/openknowledge-core';
import { describe, expect, it } from 'vitest';
import { applyAgentRegistryIntents, NO_WRITER_EXECUTOR } from './agent-registry-apply.ts';

const CLAUDE_BRAIN_MCP = 'claude/mcp/project/config-entry' as SatisfierId;
const COPILOT_USER_MCP = 'copilot/mcp/user/config-entry' as SatisfierId;

function probesOf(states: Record<string, SurfaceState>): ProbeSnapshot {
  return {
    env: 'local_web',
    satisfiers: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state }])),
  };
}

function snapshotOf(states: Record<string, SurfaceState> = {}): HostSnapshot {
  return { probes: probesOf(states), detection: EMPTY_DETECTION_SNAPSHOT };
}

function recordingExecutor(): { execute: StepExecutor; wrote: string[] } {
  const wrote: string[] = [];
  return {
    wrote,
    execute: (step: PlannedStep) => {
      wrote.push(step.satisfierId);
      return { action: step.desired === 'absent' ? 'removed' : 'written' };
    },
  };
}

describe('a batch with no writer injected', () => {
  it('reports every step unwritable instead of failing the request', async () => {
    const { report } = await applyAgentRegistryIntents(
      [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }],
      { env: 'local_web', snapshot: async () => snapshotOf({ [CLAUDE_BRAIN_MCP]: 'absent' }) },
    );

    expect(report.actions).toHaveLength(1);
    expect(report.actions[0]?.action).toBe('skipped_unsupported');
    expect(report.actions[0]?.errorId).toBe('no-writer');
  });

  it('still returns a snapshot taken after the batch', async () => {
    const { snapshot } = await applyAgentRegistryIntents([], {
      env: 'local_web',
      snapshot: async () => snapshotOf({ [CLAUDE_BRAIN_MCP]: 'satisfied' }),
    });

    expect(snapshot.probes.satisfiers[CLAUDE_BRAIN_MCP]?.state).toBe('satisfied');
  });

  it('is the same answer the exported fallback gives on its own', () => {
    expect(NO_WRITER_EXECUTOR({} as PlannedStep)).toEqual({
      action: 'skipped_unsupported',
      errorId: 'no-writer',
    });
  });
});

describe('a batch with a writer injected', () => {
  it('runs the requested work and reports what happened to each artifact', async () => {
    const { execute, wrote } = recordingExecutor();

    const { report } = await applyAgentRegistryIntents(
      [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }],
      {
        execute,
        env: 'local_web',
        snapshot: async () => snapshotOf({ [CLAUDE_BRAIN_MCP]: 'absent' }),
      },
    );

    expect(wrote).toEqual([CLAUDE_BRAIN_MCP]);
    expect(report.actions.map((action) => action.action)).toEqual(['written']);
  });

  it('does not touch an artifact that is already the way it was asked to be', async () => {
    const { execute, wrote } = recordingExecutor();

    const { report } = await applyAgentRegistryIntents(
      [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }],
      {
        execute,
        env: 'local_web',
        snapshot: async () => snapshotOf({ [CLAUDE_BRAIN_MCP]: 'satisfied' }),
      },
    );

    expect(wrote).toEqual([]);
    expect(report.actions.map((action) => action.action)).toEqual(['unchanged']);
  });

  it('keeps going after a writer throws, and names the failure', async () => {
    const execute: StepExecutor = (step) => {
      if (step.satisfierId === CLAUDE_BRAIN_MCP) throw new Error('disk on fire');
      return { action: 'written' };
    };

    const { report } = await applyAgentRegistryIntents(
      [
        { satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' },
        { satisfierId: COPILOT_USER_MCP, desired: 'present' },
      ],
      {
        execute,
        env: 'local_web',
        snapshot: async () =>
          snapshotOf({ [CLAUDE_BRAIN_MCP]: 'absent', [COPILOT_USER_MCP]: 'absent' }),
      },
    );

    const failed = report.actions.find((action) => action.satisfierId === CLAUDE_BRAIN_MCP);
    expect(failed?.action).toBe('failed');
    expect(failed?.errorId).toBe('executor-threw');
    const other = report.actions.find((action) => action.satisfierId === COPILOT_USER_MCP);
    expect(other?.action).toBe('written');
  });
});

describe('a batch built from an unusable request', () => {
  it('reports a submission that is not an intent as a conflict rather than throwing', async () => {
    const { report } = await applyAgentRegistryIntents(
      [{ satisfierId: undefined, desired: 'sideways' }],
      { env: 'local_web', snapshot: async () => snapshotOf() },
    );

    expect(report.actions).toEqual([]);
    expect(report.conflicts.map((conflict) => conflict.kind)).toContain('malformed-intent');
  });

  it('reports an artifact the registry does not carry', async () => {
    const { report } = await applyAgentRegistryIntents(
      [{ satisfierId: 'nope/mcp/user/config-entry', desired: 'present' }],
      { env: 'local_web', snapshot: async () => snapshotOf() },
    );

    expect(report.conflicts.map((conflict) => conflict.kind)).toContain('unknown-satisfier');
  });
});

describe('a snapshot that cannot be taken', () => {
  it('claims nothing rather than inventing an answer', async () => {
    const { report, snapshot } = await applyAgentRegistryIntents(
      [{ satisfierId: CLAUDE_BRAIN_MCP, desired: 'present' }],
      {
        execute: () => ({ action: 'written' }),
        env: 'local_web',
        snapshot: async () => {
          throw new Error('cannot read home');
        },
      },
    );

    expect(snapshot.detection.probed).toBe(false);
    expect(snapshot.probes.satisfiers).toEqual({});
    expect(report.actions.map((action) => action.action)).toEqual(['written']);
  });
});

describe('caller tier', () => {
  it('reports the caller tier it was given, not a hardcoded one, when the snapshot fails', async () => {
    const { snapshot } = await applyAgentRegistryIntents([], {
      env: 'remote_web',
      snapshot: async () => {
        throw new Error('unreadable');
      },
    });

    expect(snapshot.probes.env).toBe('remote_web');
    expect(snapshot.probes.satisfiers).toEqual({});
  });
});

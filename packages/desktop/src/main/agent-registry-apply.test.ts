import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type {
  ApplyReport,
  HostSnapshot,
  PlannedStep,
  SurfaceState,
} from '@inkeep/openknowledge-core';
import type { IpcMainInvokeEvent } from 'electron';
import { describe, expect, test, vi } from 'vitest';
import { EDITOR_TARGETS } from '../../../cli/src/commands/editors.ts';
import { removeOwnMcpEntry } from '../../../cli/src/commands/mcp-config-removal.ts';
import { ensurePiBridge } from '../../../cli/src/commands/pi-acp-bridge.ts';
import { collectCliHostSnapshot } from '../../../cli/src/integrations/registry-probes.ts';
import type {
  AgentIntegrationsApplyRequest,
  AgentIntegrationsApplyResult,
  McpWiringEditorId,
} from '../shared/ipc-channels.ts';
import {
  type AgentRegistryWriterSurfaces,
  applyIntents,
  createAgentIntegrationsApplyDelegate,
  createDesktopStepExecutor,
} from './agent-registry-apply.ts';

const BRAIN = '/proj';
const EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

const CLAUDE_USER_MCP = 'claude/mcp/user/config-entry';
const CLAUDE_PROJECT_MCP = 'claude/mcp/project/config-entry';
const CLAUDE_USER_SKILL = 'claude/skill/user/skill-bundle-copy';
const CODEX_PROJECT_MCP = 'codex/mcp/project/config-entry';
const COPILOT_PROJECT_MCP = 'copilot/mcp/project/config-entry';
const PI_PROJECT_MCP = 'pi/mcp/project/managed-file';

test('desktop CLI command dispatch has no MCP or skill fallback', async () => {
  const surfaces = makeSurfaces();
  const step = {
    satisfierId: 'claude/cli/user/cli-route',
    agentId: 'claude',
    piece: 'cli',
    scope: 'user',
    kind: 'cli-route',
    pathId: 'agent-cli-command:claude',
    desired: 'present',
  } as PlannedStep;
  const options = { surfaces, projectDir: BRAIN, logger: { warn: vi.fn() } };
  expect(await createDesktopStepExecutor(options)(step)).toEqual({
    action: 'skipped_unsupported',
    errorId: 'no-writer',
  });
  expect(surfaces.calls.userWrites).toEqual([]);
  expect(surfaces.calls.userSkillWrites).toEqual([]);
  const calls: string[] = [];
  expect(
    await createDesktopStepExecutor({
      ...options,
      surfaces: {
        ...surfaces,
        cliCommand: (agent) => {
          calls.push(agent);
          return { action: 'written' };
        },
      },
    })(step),
  ).toEqual({ action: 'written' });
  expect(calls).toEqual(['claude']);
  expect(
    await createDesktopStepExecutor({
      ...options,
      surfaces: {
        ...surfaces,
        cliCommand: () => {
          throw new Error('CLI writer must not handle an MCP path');
        },
      },
    })({ ...step, pathId: 'editor-user-config:claude' }),
  ).toEqual({ action: 'skipped_unsupported', errorId: 'no-writer' });
});

test('a project skill step has no writer', async () => {
  const execute = createDesktopStepExecutor({
    surfaces: makeSurfaces(),
    projectDir: BRAIN,
    logger: { warn: vi.fn() },
  });
  for (const desired of ['present', 'absent'] as const) {
    expect(
      await execute({
        satisfierId: 'codex/skill/project/skill-bundle-copy',
        agentId: 'codex',
        piece: 'skill',
        scope: 'project',
        kind: 'skill-bundle-copy',
        pathId: 'editor-project-skill-root:codex',
        desired,
      } as PlannedStep),
    ).toEqual({ action: 'skipped_unsupported', errorId: 'no-writer' });
  }
});

test('a user skill copy the tool already reads applies as a no-op', async () => {
  const surfaces = makeSurfaces({ userSkillWriteAction: 'skipped-present' });
  const step = {
    satisfierId: 'codex/skill/user/skill-bundle-copy',
    agentId: 'codex',
    piece: 'skill',
    scope: 'user',
    kind: 'skill-bundle-copy',
    pathId: 'editor-user-skill-root:codex',
    desired: 'present',
  } as PlannedStep;
  const execute = createDesktopStepExecutor({
    surfaces,
    projectDir: BRAIN,
    logger: { warn: vi.fn() },
  });
  expect(await execute(step)).toEqual({ action: 'no_op' });
  expect(surfaces.calls.userSkillWrites).toEqual(['codex']);
});

test.each([
  ['user', 'editor-user-skill-root:codex', 'present'],
  ['user', 'editor-user-skill-root:codex', 'absent'],
] as const)(
  'a %s skill folder at %s that OpenKnowledge did not write reads as foreign when set %s',
  async (scope, pathId, desired) => {
    const surfaces = makeSurfaces({
      userSkillWriteAction: 'skipped-foreign',
      userSkillRemoveAction: 'skipped-foreign',
    });
    const step = {
      satisfierId: `codex/skill/${scope}/skill-bundle-copy`,
      agentId: 'codex',
      piece: 'skill',
      scope,
      kind: 'skill-bundle-copy',
      pathId,
      desired,
    } as PlannedStep;
    const execute = createDesktopStepExecutor({
      surfaces,
      projectDir: BRAIN,
      logger: { warn: vi.fn() },
    });
    expect(await execute(step)).toEqual({ action: 'skipped_foreign', errorId: 'foreign-artifact' });
  },
);

interface Calls {
  userWrites: McpWiringEditorId[];
  userRemovals: McpWiringEditorId[];
  projectWrites: Array<{ id: McpWiringEditorId; path: string }>;
  projectRemovals: Array<{ id: McpWiringEditorId; path: string }>;
  userSkillWrites: McpWiringEditorId[];
  userSkillRemovals: McpWiringEditorId[];
  userSkillDecisions: boolean[];
}

interface SurfaceOverrides {
  userWriteAction?: 'written' | 'overwritten' | 'declined' | 'failed' | 'skipped-missing';
  userRemoveKind?: 'removed' | 'not-present' | 'left-foreign' | 'declined';
  projectWriteAction?: 'written' | 'overwritten' | 'declined' | 'failed';
  projectRemoveKind?: 'removed' | 'not-present' | 'left-foreign' | 'declined';
  projectWriteThrows?: boolean;
  userRemoveError?: unknown;
  projectRemoveError?: unknown;
  userSkillWriteAction?:
    | 'written'
    | 'overwritten'
    | 'skipped-unsupported'
    | 'skipped-present'
    | 'skipped-foreign'
    | 'failed';
  userSkillPresentAnywhere?: boolean;
  userSkillRemoveAction?:
    | 'removed'
    | 'not-present'
    | 'skipped-unsupported'
    | 'skipped-foreign'
    | 'failed';
  projectConfigFor?: McpWiringEditorId[];
}

function makeSurfaces(
  overrides: SurfaceOverrides = {},
): AgentRegistryWriterSurfaces & { calls: Calls } {
  const calls: Calls = {
    userWrites: [],
    userRemovals: [],
    projectWrites: [],
    projectRemovals: [],
    userSkillWrites: [],
    userSkillRemovals: [],
    userSkillDecisions: [],
  };
  const withProjectConfig = new Set<string>(
    overrides.projectConfigFor ?? ['claude', 'codex', 'cursor', 'opencode', 'pi'],
  );

  return {
    calls,
    global: {
      allEditorIds: ['claude', 'codex', 'cursor', 'copilot', 'opencode', 'claude-desktop'],
      writeUserMcpConfigs: async ({ editors }) => {
        calls.userWrites.push(...editors);
        return editors.map((editorId) => ({
          editorId,
          action: overrides.userWriteAction ?? ('written' as const),
        }));
      },
      removeUserMcpEntry: (editorId) => {
        calls.userRemovals.push(editorId);
        if (overrides.userRemoveError !== undefined) throw overrides.userRemoveError;
        return { kind: overrides.userRemoveKind ?? ('removed' as const) };
      },
      writeUserSkill: (editorId) => {
        calls.userSkillWrites.push(editorId);
        return { action: overrides.userSkillWriteAction ?? ('written' as const) };
      },
      userSkillPresentAnywhere: () => overrides.userSkillPresentAnywhere ?? false,
      recordUserSkillDecision: (enabled) => {
        calls.userSkillDecisions.push(enabled);
      },
      removeUserSkill: (editorId) => {
        calls.userSkillRemovals.push(editorId);
        return { action: overrides.userSkillRemoveAction ?? ('removed' as const) };
      },
    },
    project: {
      projectConfigPath: (id, brainDir) =>
        withProjectConfig.has(id) ? `${brainDir}/${id}.config` : null,
      writeProjectMcpConfig: ({ id, projectPath: brainPath }) => {
        if (overrides.projectWriteThrows) throw new Error('exploded');
        calls.projectWrites.push({ id, path: brainPath });
        const action = overrides.projectWriteAction ?? 'written';
        if (action === 'failed') return { action: 'failed', error: 'disk full' };
        if (action === 'declined') return { action: 'declined', reason: 'unparseable' };
        return { action };
      },
      removeProjectMcpEntry: (id, _brainDir, brainPath) => {
        calls.projectRemovals.push({ id, path: brainPath });
        if (overrides.projectRemoveError !== undefined) throw overrides.projectRemoveError;
        return { kind: overrides.projectRemoveKind ?? 'removed' } as ReturnType<
          AgentRegistryWriterSurfaces['project']['removeProjectMcpEntry']
        >;
      },
    },
  };
}

function snapshotWith(states: Record<string, SurfaceState>): HostSnapshot {
  return {
    probes: {
      env: 'desktop',
      satisfiers: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { state }])),
    },
    detection: { detected: ['claude', 'codex', 'copilot'], probed: true },
  };
}

function want(satisfierId: string): AgentIntegrationsApplyRequest['intents'][number] {
  return { satisfierId, desired: 'present' };
}

function drop(satisfierId: string): AgentIntegrationsApplyRequest['intents'][number] {
  return { satisfierId, desired: 'absent' };
}

async function apply(
  surfaces: AgentRegistryWriterSurfaces,
  intents: AgentIntegrationsApplyRequest['intents'],
  states: Record<string, SurfaceState>,
  brainDir: string | null = BRAIN,
) {
  return applyIntents(
    { intents },
    { surfaces, projectDir: brainDir, snapshot: async () => snapshotWith(states) },
  );
}

function actionFor(
  report: Awaited<ReturnType<typeof applyIntents>>['report'],
  satisfierId: string,
) {
  return report.actions.find((entry) => entry.satisfierId === satisfierId);
}

function piFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-desktop-pi-removal-')));
  const brainDir = join(root, 'project');
  const home = join(root, 'home');
  mkdirSync(brainDir);
  mkdirSync(home);
  const bridgePath = join(brainDir, '.pi', 'extensions', 'openknowledge.ts');
  const trustPath = join(home, '.pi', 'agent', 'trust.json');
  const surfaces = makeSurfaces();
  surfaces.project.projectConfigPath = (id, cwd) =>
    EDITOR_TARGETS[id].projectConfigPath?.(cwd) ?? null;
  surfaces.project.removeProjectMcpEntry = (id, cwd, path) =>
    removeOwnMcpEntry(EDITOR_TARGETS[id], cwd, home, path, {});
  return { root, projectDir: brainDir, home, bridgePath, trustPath, surfaces };
}

describe('applyIntents on the desktop host', () => {
  test('a read with no intents takes one snapshot', async () => {
    let taken = 0;
    const { snapshot } = await applyIntents(
      { intents: [] },
      {
        surfaces: makeSurfaces(),
        projectDir: BRAIN,
        snapshot: async () => {
          taken += 1;
          return snapshotWith({ [CLAUDE_PROJECT_MCP]: 'satisfied' });
        },
      },
    );

    expect(taken).toBe(1);
    expect(snapshot).toEqual(snapshotWith({ [CLAUDE_PROJECT_MCP]: 'satisfied' }));
  });

  test('a project MCP intent runs the project MCP writer', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [want(CLAUDE_PROJECT_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'absent',
    });

    expect(surfaces.calls.projectWrites).toEqual([
      { id: 'claude', path: `${BRAIN}/claude.config` },
    ]);
    expect(actionFor(report, CLAUDE_PROJECT_MCP)?.action).toBe('written');
  });

  test('a user MCP intent runs the user-global writer', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [want(CLAUDE_USER_MCP)], {
      [CLAUDE_USER_MCP]: 'absent',
    });

    expect(surfaces.calls.userWrites).toEqual(['claude']);
    expect(actionFor(report, CLAUDE_USER_MCP)?.action).toBe('written');
  });

  test('a shared workspace file is written through the editor that owns it', async () => {
    const surfaces = makeSurfaces();

    await apply(surfaces, [want(COPILOT_PROJECT_MCP), want(CLAUDE_PROJECT_MCP)], {
      [COPILOT_PROJECT_MCP]: 'absent',
      [CLAUDE_PROJECT_MCP]: 'absent',
    });

    expect(surfaces.calls.projectWrites).toEqual([
      { id: 'claude', path: `${BRAIN}/claude.config` },
      { id: 'claude', path: `${BRAIN}/claude.config` },
    ]);
  });

  test('one failed write does not stop the rest of the batch', async () => {
    const surfaces = makeSurfaces({ projectWriteAction: 'failed' });

    const { report } = await apply(surfaces, [want(CLAUDE_PROJECT_MCP), want(CLAUDE_USER_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'absent',
      [CLAUDE_USER_MCP]: 'absent',
    });

    expect(actionFor(report, CLAUDE_PROJECT_MCP)).toMatchObject({
      action: 'failed',
      errorId: 'write-failed',
    });
    expect(actionFor(report, CLAUDE_USER_MCP)?.action).toBe('written');
  });

  test('a writer that throws is reported, and the batch still finishes', async () => {
    const surfaces = makeSurfaces({ projectWriteThrows: true });

    const { report } = await apply(surfaces, [want(CLAUDE_PROJECT_MCP), want(CLAUDE_USER_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'absent',
      [CLAUDE_USER_MCP]: 'absent',
    });

    expect(actionFor(report, CLAUDE_PROJECT_MCP)).toMatchObject({
      action: 'failed',
      errorId: 'executor-threw',
    });
    expect(actionFor(report, CLAUDE_USER_MCP)?.action).toBe('written');
  });

  test.each(['user', 'project'] as const)(
    'logs a thrown %s MCP removal reason and continues the batch',
    async (scope) => {
      const reason = 'The config directory is read-only';
      const surfaces = makeSurfaces(
        scope === 'user' ? { userRemoveError: new Error(reason) } : { projectRemoveError: reason },
      );
      const satisfier = scope === 'user' ? CLAUDE_USER_MCP : CLAUDE_PROJECT_MCP;
      const warn = vi.fn();

      const { report } = await applyIntents(
        { intents: [drop(satisfier), want(CODEX_PROJECT_MCP)] },
        {
          surfaces,
          projectDir: BRAIN,
          logger: { warn },
          snapshot: async () =>
            snapshotWith({ [satisfier]: 'satisfied', [CODEX_PROJECT_MCP]: 'absent' }),
        },
      );

      expect(actionFor(report, satisfier)).toMatchObject({
        action: 'failed',
        errorId: 'write-failed',
      });
      expect(actionFor(report, CODEX_PROJECT_MCP)?.action).toBe('written');
      expect(warn).toHaveBeenCalledWith('MCP config removal failed', {
        channel: 'ok:integrations:dispatch',
        editor: 'claude',
        scope,
        ...(scope === 'project' ? { path: `${BRAIN}/claude.config` } : {}),
        reason,
      });
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'logs an inaccessible recorded Pi trust store when the bridge disappears after probing',
    async () => {
      const { root, projectDir: brainDir, home, bridgePath, trustPath, surfaces } = piFixture();
      try {
        expect((await ensurePiBridge(brainDir, { mode: 'published' }, home, {})).ok).toBe(true);
        const before = readFileSync(trustPath, 'utf8');
        chmodSync(trustPath, 0o000);
        const remove = surfaces.project.removeProjectMcpEntry;
        surfaces.project.removeProjectMcpEntry = (...args) => {
          rmSync(bridgePath);
          return remove(...args);
        };
        const warn = vi.fn();

        const { report, snapshot } = await applyIntents(
          { intents: [drop(PI_PROJECT_MCP)] },
          {
            surfaces,
            projectDir: brainDir,
            logger: { warn },
            snapshot: () => collectCliHostSnapshot({ cwd: brainDir, home }),
          },
        );

        expect(actionFor(report, PI_PROJECT_MCP)).toMatchObject({
          action: 'failed',
          errorId: 'write-failed',
        });
        expect(warn).toHaveBeenCalledWith(
          'MCP config removal failed',
          expect.objectContaining({
            editor: 'pi',
            path: bridgePath,
            reason: expect.stringContaining(trustPath),
          }),
        );
        expect(warn.mock.calls[0]?.[1].reason).toContain('permissions');
        chmodSync(trustPath, 0o600);
        expect(readFileSync(trustPath, 'utf8')).toBe(before);
        expect(existsSync(bridgePath)).toBe(false);
        expect(existsSync(join(home, '.openknowledge', 'pi-trust'))).toBe(true);
        expect(snapshot.probes.satisfiers[PI_PROJECT_MCP]?.state).toBe('absent');
      } finally {
        if (existsSync(trustPath)) chmodSync(trustPath, 0o600);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.each(['kept-shared', 'kept-unowned'] as const)(
    'logs the reason for a successful Pi removal with %s trust',
    async (trust) => {
      const { root, projectDir: brainDir, home, bridgePath, trustPath, surfaces } = piFixture();
      try {
        if (trust === 'kept-unowned') {
          mkdirSync(dirname(trustPath), { recursive: true });
          writeFileSync(trustPath, JSON.stringify({ [brainDir]: true }));
        }
        expect((await ensurePiBridge(brainDir, { mode: 'published' }, home, {})).ok).toBe(true);
        if (trust === 'kept-shared') mkdirSync(join(brainDir, '.pi', 'prompts'));
        const before = readFileSync(trustPath, 'utf8');
        const warn = vi.fn();

        const { report } = await applyIntents(
          { intents: [drop(PI_PROJECT_MCP)] },
          {
            surfaces,
            projectDir: brainDir,
            logger: { warn },
            snapshot: () => collectCliHostSnapshot({ cwd: brainDir, home }),
          },
        );

        expect(actionFor(report, PI_PROJECT_MCP)?.action).toBe('removed');
        expect(warn).toHaveBeenCalledWith(
          'MCP config removal retained Pi folder trust',
          expect.objectContaining({
            editor: 'pi',
            path: bridgePath,
            trust,
            trustDetail: expect.any(String),
          }),
        );
        if (trust === 'kept-shared') {
          expect(warn.mock.calls[0]?.[1].trustDetail).toContain(
            JSON.stringify(join(brainDir, '.pi', 'prompts')),
          );
        }
        expect(existsSync(bridgePath)).toBe(false);
        expect(readFileSync(trustPath, 'utf8')).toBe(before);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test('a partial failure still comes back with a fresh snapshot', async () => {
    const surfaces = makeSurfaces({ projectWriteAction: 'failed' });

    const { snapshot } = await apply(surfaces, [want(CLAUDE_PROJECT_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'absent',
    });

    expect(snapshot.probes.satisfiers[CLAUDE_PROJECT_MCP]).toEqual({ state: 'absent' });
    expect(snapshot.detection.probed).toBe(true);
  });

  test('an entry OK does not own is left alone, not clobbered', async () => {
    const surfaces = makeSurfaces({ projectRemoveKind: 'left-foreign' });

    const { report } = await apply(surfaces, [drop(CLAUDE_PROJECT_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'satisfied',
      [COPILOT_PROJECT_MCP]: 'absent',
    });

    expect(actionFor(report, CLAUDE_PROJECT_MCP)).toMatchObject({
      action: 'skipped_foreign',
      errorId: 'foreign-artifact',
    });
  });

  test('removing something that was never there is a no-op, not a failure', async () => {
    const surfaces = makeSurfaces({ userRemoveKind: 'not-present' });

    const { report } = await apply(surfaces, [drop(CLAUDE_USER_MCP)], {
      [CLAUDE_USER_MCP]: 'satisfied',
    });

    expect(actionFor(report, CLAUDE_USER_MCP)?.action).toBe('no_op');
  });

  test('an editor with no project surface here reports a missing surface', async () => {
    const surfaces = makeSurfaces({ projectConfigFor: ['claude'] });

    const { report } = await apply(surfaces, [want(CODEX_PROJECT_MCP)], {
      [CODEX_PROJECT_MCP]: 'absent',
    });

    expect(actionFor(report, CODEX_PROJECT_MCP)).toMatchObject({
      action: 'skipped_missing',
      errorId: 'surface-missing',
    });
    expect(surfaces.calls.projectWrites).toEqual([]);
  });

  test('a project intent with no project open never reaches a writer', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(
      surfaces,
      [want(CLAUDE_PROJECT_MCP)],
      { [CLAUDE_PROJECT_MCP]: 'absent' },
      null,
    );

    expect(actionFor(report, CLAUDE_PROJECT_MCP)?.action).toBe('skipped_missing');
    expect(surfaces.calls.projectWrites).toEqual([]);
  });

  test('the user-global skill bundle installs into just the agent whose row it is', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [want(CLAUDE_USER_SKILL)], {
      [CLAUDE_USER_SKILL]: 'absent',
    });

    expect(actionFor(report, CLAUDE_USER_SKILL)).toMatchObject({ action: 'written' });
    expect(surfaces.calls.userSkillWrites).toEqual(['claude']);
  });

  test('a landed user-skill install records the decision the launch reclaim reads', async () => {
    const surfaces = makeSurfaces();

    await apply(surfaces, [want(CLAUDE_USER_SKILL)], { [CLAUDE_USER_SKILL]: 'absent' });

    expect(surfaces.calls.userSkillDecisions).toEqual([true]);
  });

  test('a removal that leaves a copy behind records nothing', async () => {
    const surfaces = makeSurfaces({ userSkillPresentAnywhere: true });

    await apply(surfaces, [drop(CLAUDE_USER_SKILL)], { [CLAUDE_USER_SKILL]: 'satisfied' });

    expect(surfaces.calls.userSkillDecisions).toEqual([]);
  });

  test('a removal that empties the last copy records false', async () => {
    const surfaces = makeSurfaces({ userSkillPresentAnywhere: false });

    await apply(surfaces, [drop(CLAUDE_USER_SKILL)], { [CLAUDE_USER_SKILL]: 'satisfied' });

    expect(surfaces.calls.userSkillDecisions).toEqual([false]);
  });

  test('a failed user-skill write reports failed and does not record a decision', async () => {
    const surfaces = makeSurfaces({ userSkillWriteAction: 'failed' });

    const { report } = await apply(surfaces, [want(CLAUDE_USER_SKILL)], {
      [CLAUDE_USER_SKILL]: 'absent',
    });

    expect(actionFor(report, CLAUDE_USER_SKILL)).toMatchObject({
      action: 'failed',
      errorId: 'write-failed',
    });
    expect(surfaces.calls.userSkillDecisions).toEqual([]);
  });

  test('re-running the same Save touches nothing the second time', async () => {
    const surfaces = makeSurfaces();

    await apply(surfaces, [want(CLAUDE_PROJECT_MCP)], { [CLAUDE_PROJECT_MCP]: 'satisfied' });

    expect(surfaces.calls.projectWrites).toEqual([]);
    expect(surfaces.calls.projectRemovals).toEqual([]);
  });

  test('a removal that would strand a peer is withheld rather than written', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [drop(CLAUDE_PROJECT_MCP)], {
      [CLAUDE_PROJECT_MCP]: 'satisfied',
      [COPILOT_PROJECT_MCP]: 'satisfied',
    });

    expect(report.conflicts.map((conflict) => conflict.kind)).toContain('unresolved-shared-copy');
    expect(surfaces.calls.projectRemovals).toEqual([]);
    expect(report.withheld).toContain(CLAUDE_PROJECT_MCP);
  });

  test('an unknown satisfier is a conflict, not a crash', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [want('not/a/real/satisfier')], {});

    expect(report.conflicts.map((conflict) => conflict.kind)).toEqual(['unknown-satisfier']);
    expect(report.actions).toEqual([]);
  });

  test('an empty batch is a no-op', async () => {
    const surfaces = makeSurfaces();

    const { report } = await apply(surfaces, [], {});

    expect(report).toEqual({ actions: [], conflicts: [], withheld: [] });
  });
});

function delegateFor(
  surfaces: AgentRegistryWriterSurfaces,
  opts: {
    available?: boolean;
    devBuild?: boolean;
    projectDir?: string | null;
    states?: Record<string, SurfaceState>;
    snapshot?: (brainDir: string | null, brainStore: boolean) => Promise<HostSnapshot>;
    observeReport?: (report: ApplyReport) => void;
    hasProjectStore?: boolean;
  } = {},
) {
  const delegate = createAgentIntegrationsApplyDelegate({
    available: opts.available ?? true,
    devBuild: opts.devBuild,
    observeReport: opts.observeReport,
    surfaces,
    resolveProjectDir: () => (opts.projectDir === undefined ? BRAIN : opts.projectDir),
    hasBrainStore: () => opts.hasProjectStore === true,
    snapshot: opts.snapshot ?? (async () => snapshotWith(opts.states ?? {})),
  });
  return (request: AgentIntegrationsApplyRequest): Promise<AgentIntegrationsApplyResult> =>
    delegate(EVENT, request);
}

describe('the batch arm of the AI-tools channel', () => {
  test('a clean batch resolves ok with its report and snapshot', async () => {
    const surfaces = makeSurfaces();
    const apply = delegateFor(surfaces, { states: { [CLAUDE_PROJECT_MCP]: 'absent' } });

    const result = await apply({ intents: [want(CLAUDE_PROJECT_MCP)] });

    expect(result.ok).toBe(true);
    expect(result.report.actions).toHaveLength(1);
    expect(result.snapshot.detection.probed).toBe(true);
  });

  test('a failed item resolves not-ok but still carries the report and snapshot', async () => {
    const surfaces = makeSurfaces({ projectWriteAction: 'failed' });
    const apply = delegateFor(surfaces, { states: { [CLAUDE_PROJECT_MCP]: 'absent' } });

    const result = await apply({ intents: [want(CLAUDE_PROJECT_MCP)] });

    expect(result.ok).toBe(false);
    expect(result.report.actions[0]?.errorId).toBe('write-failed');
    expect(result.snapshot.probes.satisfiers[CLAUDE_PROJECT_MCP]).toEqual({ state: 'absent' });
  });

  test('every applied report reaches the report observer, removals included', async () => {
    const surfaces = makeSurfaces();
    const reports: ApplyReport[] = [];
    const apply = delegateFor(surfaces, {
      states: { [CLAUDE_PROJECT_MCP]: 'satisfied' },
      observeReport: (report) => reports.push(report),
    });

    const result = await apply({ intents: [drop(CLAUDE_PROJECT_MCP)] });

    expect(result.report.actions.map((action) => action.action)).toEqual(['removed']);
    expect(reports).toEqual([result.report]);
  });

  test('an unavailable build refuses to write anything', async () => {
    const surfaces = makeSurfaces();
    const apply = delegateFor(surfaces, {
      available: false,
      states: { [CLAUDE_PROJECT_MCP]: 'absent' },
    });

    const result = await apply({ intents: [want(CLAUDE_PROJECT_MCP)] });

    expect(result).toMatchObject({ ok: false, unavailable: true });
    expect(result).not.toHaveProperty('devBuild');
    expect(surfaces.calls.projectWrites).toEqual([]);
  });

  test('an unavailable dev build says it is a dev build', async () => {
    const surfaces = makeSurfaces();
    const apply = delegateFor(surfaces, { available: false, devBuild: true });

    const result = await apply({ intents: [want(CLAUDE_PROJECT_MCP)] });

    expect(result).toMatchObject({ ok: false, unavailable: true, devBuild: true });
    expect(surfaces.calls.projectWrites).toEqual([]);
  });

  test('the snapshot is read from the project store only for a window whose project has no folder here', async () => {
    const scopesSeen = async (brainDir: string | null | undefined, hasBrainStore: boolean) => {
      const seen = new Set<string>();
      await delegateFor(makeSurfaces(), {
        projectDir: brainDir,
        hasProjectStore: hasBrainStore,
        snapshot: async (dir, brainStore) => {
          seen.add(`${dir}:${brainStore}`);
          return snapshotWith({});
        },
      })({ intents: [] });
      return [...seen];
    };

    expect(await scopesSeen(null, true)).toEqual(['null:true']);
    expect(await scopesSeen(null, false)).toEqual(['null:false']);
    expect(await scopesSeen(undefined, true)).toEqual([`${BRAIN}:false`]);
  });

  test('a snapshot that cannot be taken claims nothing rather than guessing', async () => {
    const surfaces = makeSurfaces();
    const apply = delegateFor(surfaces, {
      snapshot: async () => {
        throw new Error('probe exploded');
      },
    });

    const result = await apply({ intents: [want(CLAUDE_PROJECT_MCP)] });

    expect(result.snapshot.detection).toEqual({ detected: [], probed: false });
    expect(result.snapshot.probes.satisfiers).toEqual({});
  });
});

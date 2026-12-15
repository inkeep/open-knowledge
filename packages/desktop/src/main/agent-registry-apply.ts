import {
  type AgentId,
  type AppliedStep,
  type ApplyErrorId,
  type ApplyReport,
  buildConnectionsView,
  EMPTY_DETECTION_SNAPSHOT,
  EMPTY_PROBE_SNAPSHOT,
  type ExecutedOutcome,
  executePlan,
  type HostSnapshot,
  type PlannedStep,
  parsePathId,
  planIntents,
  type SatisfierId,
  type StepExecutor,
} from '@inkeep/openknowledge-core';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  AgentIntegrationsApplyRequest,
  AgentIntegrationsApplyResult,
  McpWiringEditorId,
} from '../shared/ipc-channels.ts';
import type { BrainIntegrationsCliSurface } from './brain-integrations-settings.ts';
import type { IntegrationsCliSurface } from './integrations-settings.ts';
import { logIpcError } from './ipc-log.ts';

const CHANNEL = 'ok:integrations:dispatch';

export type GlobalWriterSurface = Pick<
  IntegrationsCliSurface,
  | 'allEditorIds'
  | 'writeUserMcpConfigs'
  | 'removeUserMcpEntry'
  | 'writeUserSkill'
  | 'removeUserSkill'
  | 'recordUserSkillDecision'
  | 'userSkillPresentAnywhere'
>;

export type ProjectWriterSurface = Pick<
  BrainIntegrationsCliSurface,
  'projectConfigPath' | 'writeProjectMcpConfig' | 'removeProjectMcpEntry'
>;

export interface AgentRegistryWriterSurfaces {
  readonly global: GlobalWriterSurface;
  readonly project: ProjectWriterSurface;
  readonly cliCommand?: (agent: AgentId, desired: PlannedStep['desired']) => ExecutedOutcome;
}

function fail(errorId: ApplyErrorId): ExecutedOutcome {
  return { action: 'failed', errorId };
}

function logWriteFailure(
  logger: AgentIntegrationsLogger,
  editor: McpWiringEditorId,
  reason: string | undefined,
): void {
  logger.warn('skill write failed', { channel: CHANNEL, editor, reason: reason ?? '' });
}

function logMcpRemovalFailure(
  logger: AgentIntegrationsLogger,
  editor: McpWiringEditorId,
  error: unknown,
  path?: string,
): void {
  logger.warn('MCP config removal failed', {
    channel: CHANNEL,
    editor,
    ...(path === undefined ? { scope: 'user' } : { scope: 'project', path }),
    reason: error instanceof Error ? error.message : String(error),
  });
}

function missing(): ExecutedOutcome {
  return { action: 'skipped_missing', errorId: 'surface-missing' };
}

function applyUserMcp(
  global: GlobalWriterSurface,
  editor: McpWiringEditorId,
  desired: PlannedStep['desired'],
  logger: AgentIntegrationsLogger,
): ExecutedOutcome | Promise<ExecutedOutcome> {
  if (!global.allEditorIds.includes(editor)) return missing();

  if (desired === 'absent') {
    try {
      switch (global.removeUserMcpEntry(editor).kind) {
        case 'removed':
          return { action: 'removed' };
        case 'not-present':
          return { action: 'no_op' };
        case 'left-foreign':
          return { action: 'skipped_foreign', errorId: 'foreign-artifact' };
        case 'declined':
          return { action: 'declined', errorId: 'write-declined' };
      }
    } catch (error) {
      logMcpRemovalFailure(logger, editor, error);
      return fail('write-failed');
    }
  }

  return global.writeUserMcpConfigs({ editors: [editor] }).then((results) => {
    const result = results.find((entry) => entry.editorId === editor);
    if (result === undefined) return fail('write-failed');
    switch (result.action) {
      case 'written':
      case 'overwritten':
        return { action: result.action };
      case 'declined':
        return { action: 'declined', errorId: 'write-declined' };
      case 'skipped-missing':
        return missing();
      case 'skipped-flag':
        return { action: 'skipped_unsupported', errorId: 'no-writer' };
      case 'failed':
        return fail('write-failed');
    }
  });
}

function applyProjectMcp(
  brain: ProjectWriterSurface,
  editor: McpWiringEditorId,
  brainDir: string,
  desired: PlannedStep['desired'],
  logger: AgentIntegrationsLogger,
): ExecutedOutcome {
  const brainPath = brain.projectConfigPath(editor, brainDir);
  if (brainPath === null) return missing();

  if (desired === 'absent') {
    try {
      const result = brain.removeProjectMcpEntry(editor, brainDir, brainPath);
      if (result.kind === 'removed' && result.trustDetail) {
        logger.warn('MCP config removal retained Pi folder trust', {
          channel: CHANNEL,
          editor,
          path: brainPath,
          trust: result.trust,
          trustDetail: result.trustDetail,
        });
      }
      switch (result.kind) {
        case 'removed':
          return { action: 'removed' };
        case 'not-present':
          return { action: 'no_op' };
        case 'left-foreign':
          return { action: 'skipped_foreign', errorId: 'foreign-artifact' };
        case 'declined':
          return { action: 'declined', errorId: 'write-declined' };
      }
    } catch (error) {
      logMcpRemovalFailure(logger, editor, error, brainPath);
      return fail('write-failed');
    }
  }

  const result = brain.writeProjectMcpConfig({
    id: editor,
    projectDir: brainDir,
    projectPath: brainPath,
  });
  switch (result.action) {
    case 'written':
    case 'overwritten':
      return { action: result.action };
    case 'declined':
      return { action: 'declined', errorId: 'write-declined' };
    case 'failed':
      return fail('write-failed');
  }
}

function applyUserSkill(
  global: GlobalWriterSurface,
  editor: McpWiringEditorId,
  desired: PlannedStep['desired'],
  logger: AgentIntegrationsLogger,
): ExecutedOutcome {
  if (desired === 'absent') {
    const removed = global.removeUserSkill(editor);
    switch (removed.action) {
      case 'removed':
        return { action: 'removed' };
      case 'not-present':
        return { action: 'no_op' };
      case 'skipped-unsupported':
        return missing();
      case 'skipped-foreign':
        return { action: 'skipped_foreign', errorId: 'foreign-artifact' };
      case 'kept-changed':
        return { action: 'skipped_foreign', errorId: 'kept-changed-copy' };
      case 'failed':
        logWriteFailure(logger, editor, removed.error);
        return fail('write-failed');
    }
  }
  const written = global.writeUserSkill(editor);
  switch (written.action) {
    case 'written':
    case 'overwritten':
      return { action: written.action };
    case 'skipped-present':
      return { action: 'no_op' };
    case 'skipped-foreign':
      return { action: 'skipped_foreign', errorId: 'foreign-artifact' };
    case 'skipped-unsupported':
      return missing();
    case 'failed':
      logWriteFailure(logger, editor, written.error);
      return fail('write-failed');
  }
}

interface DesktopStepExecutorOptions {
  readonly surfaces: AgentRegistryWriterSurfaces;
  readonly projectDir: string | null;
  readonly logger: AgentIntegrationsLogger;
}

export function createDesktopStepExecutor(options: DesktopStepExecutorOptions): StepExecutor {
  const { surfaces, projectDir: brainDir } = options;

  return (step) => {
    const location = step.pathId === undefined ? null : parsePathId(step.pathId);
    if (step.piece === 'cli') {
      if (step.scope !== 'user' || location?.kind !== 'agent-cli-command')
        return { action: 'skipped_unsupported', errorId: 'no-writer' };
      return (
        surfaces.cliCommand?.(location.agent, step.desired) ?? {
          action: 'skipped_unsupported',
          errorId: 'no-writer',
        }
      );
    }
    switch (location?.kind) {
      case 'editor-user-config':
        return step.piece === 'mcp' && step.scope === 'user'
          ? applyUserMcp(surfaces.global, location.editor, step.desired, options.logger)
          : { action: 'skipped_unsupported', errorId: 'no-writer' };
      case 'editor-user-skill-root':
        return step.piece === 'skill' && step.scope === 'user'
          ? applyUserSkill(surfaces.global, location.editor, step.desired, options.logger)
          : { action: 'skipped_unsupported', errorId: 'no-writer' };
      case 'central-skill-store':
        return step.piece === 'skill' && step.scope === 'user' && step.agentId !== 'gemini'
          ? applyUserSkill(surfaces.global, step.agentId, step.desired, options.logger)
          : { action: 'skipped_unsupported', errorId: 'no-writer' };
      case 'editor-project-config':
        if (step.piece !== 'mcp' || step.scope !== 'project')
          return { action: 'skipped_unsupported', errorId: 'no-writer' };
        return brainDir === null
          ? missing()
          : applyProjectMcp(
              surfaces.project,
              location.editor,
              brainDir,
              step.desired,
              options.logger,
            );
      default:
        return { action: 'skipped_unsupported', errorId: 'no-writer' };
    }
  };
}

function userSkillOutcome(actions: readonly AppliedStep[]): 'installed' | 'removed' | null {
  const steps = actions.filter((action) => action.piece === 'skill' && action.scope === 'user');
  if (steps.some((s) => s.action === 'written' || s.action === 'overwritten')) return 'installed';
  if (steps.some((s) => s.action === 'removed')) return 'removed';
  return null;
}

export interface ApplyIntentsOptions {
  readonly surfaces: AgentRegistryWriterSurfaces;
  readonly projectDir: string | null;
  readonly logger?: AgentIntegrationsLogger;
  readonly snapshot: () => Promise<HostSnapshot>;
}

export async function applyIntents(
  request: AgentIntegrationsApplyRequest | null | undefined,
  options: ApplyIntentsOptions,
): Promise<{ report: ApplyReport; snapshot: HostSnapshot }> {
  const before = await options.snapshot();
  const view = buildConnectionsView({
    probes: before.probes,
    detection: before.detection,
  });

  const intents = (Array.isArray(request?.intents) ? request.intents : []).map((intent) => ({
    satisfierId: intent?.satisfierId as SatisfierId,
    desired: intent?.desired,
  }));

  const report = await executePlan(
    planIntents(intents, view),
    createDesktopStepExecutor({
      surfaces: options.surfaces,
      projectDir: options.projectDir,
      logger: options.logger ?? DEFAULT_LOGGER,
    }),
  );

  const userSkill = userSkillOutcome(report.actions);
  if (userSkill === 'installed') {
    options.surfaces.global.recordUserSkillDecision?.(true);
  } else if (userSkill === 'removed' && !options.surfaces.global.userSkillPresentAnywhere()) {
    options.surfaces.global.recordUserSkillDecision?.(false);
  }

  return { report, snapshot: intents.length === 0 ? before : await options.snapshot() };
}

interface AgentIntegrationsLogger {
  warn(msg: string, ctx?: object): void;
}

const DEFAULT_LOGGER: AgentIntegrationsLogger = {
  warn: (msg, ctx) => console.warn('[agent-integrations-apply]', msg, ctx ?? ''),
};

export interface AgentIntegrationsApplyDelegateOpts {
  available: boolean;
  devBuild?: boolean;
  surfaces: AgentRegistryWriterSurfaces;
  resolveProjectDir(event: IpcMainInvokeEvent): string | null;
  hasBrainStore?(event: IpcMainInvokeEvent): boolean;
  snapshot(brainDir: string | null, brainStore: boolean): Promise<HostSnapshot>;
  logger?: AgentIntegrationsLogger;
  observeReport?: (report: ApplyReport) => void;
}

export type AgentIntegrationsApplyDelegate = (
  event: IpcMainInvokeEvent,
  request: AgentIntegrationsApplyRequest,
) => Promise<AgentIntegrationsApplyResult>;

const EMPTY_REPORT: ApplyReport = { actions: [], conflicts: [], withheld: [] };
const EMPTY_SNAPSHOT: HostSnapshot = {
  probes: EMPTY_PROBE_SNAPSHOT,
  detection: EMPTY_DETECTION_SNAPSHOT,
};

export function createAgentIntegrationsApplyDelegate(
  opts: AgentIntegrationsApplyDelegateOpts,
): AgentIntegrationsApplyDelegate {
  const {
    available,
    devBuild = false,
    surfaces,
    resolveProjectDir: resolveBrainDir,
    logger = DEFAULT_LOGGER,
  } = opts;

  async function safeSnapshot(brainDir: string | null, brainStore: boolean): Promise<HostSnapshot> {
    try {
      return await opts.snapshot(brainDir, brainStore);
    } catch (err) {
      logger.warn('host snapshot failed', { err });
      return EMPTY_SNAPSHOT;
    }
  }

  async function run(
    event: IpcMainInvokeEvent,
    request: AgentIntegrationsApplyRequest,
  ): Promise<AgentIntegrationsApplyResult> {
    let brainDir: string | null;
    try {
      brainDir = resolveBrainDir(event);
    } catch (err) {
      logger.warn('resolveProjectDir threw', { err });
      brainDir = null;
    }
    const brainStore = brainDir === null && opts.hasBrainStore?.(event) === true;

    if (!available) {
      const snapshot = await safeSnapshot(brainDir, brainStore);
      logIpcError({
        event: 'ipc.error',
        channel: CHANNEL,
        reason: 'apply-unavailable',
        handler: 'agentIntegrationsApply',
      });
      return {
        ok: false,
        error: 'Managing AI tool connections is unavailable in this build.',
        unavailable: true,
        ...(devBuild ? { devBuild: true } : {}),
        report: EMPTY_REPORT,
        snapshot,
      };
    }

    const { report, snapshot } = await applyIntents(request, {
      surfaces,
      projectDir: brainDir,
      snapshot: () => safeSnapshot(brainDir, brainStore),
      logger,
    });
    opts.observeReport?.(report);

    const failed = report.actions.filter((action) => action.errorId !== undefined);
    if (failed.length > 0 || report.conflicts.length > 0) {
      logIpcError({
        event: 'ipc.error',
        channel: CHANNEL,
        reason: 'apply-partial',
        handler: 'agentIntegrationsApply',
        cause: {
          failed: failed.map((action) => `${action.satisfierId}:${action.errorId}`),
          conflicts: report.conflicts.map((conflict) => conflict.kind),
        },
      });
      return {
        ok: false,
        error: 'Some AI tool connections could not be changed.',
        report,
        snapshot,
      };
    }

    return { ok: true, report, snapshot };
  }

  return async (event, request) => {
    try {
      return await run(event, request);
    } catch (err) {
      logIpcError({
        event: 'ipc.error',
        channel: CHANNEL,
        reason: 'apply-threw',
        handler: 'agentIntegrationsApply',
        cause: err,
      });
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        report: EMPTY_REPORT,
        snapshot: EMPTY_SNAPSHOT,
      };
    }
  };
}

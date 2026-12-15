import { relative } from 'node:path';
import type {
  McpDeclineReason,
  McpEntryClassification,
  McpRemoveOutcome,
} from '@inkeep/openknowledge';
import { currentMcpServerName } from '@inkeep/openknowledge-core';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type {
  BrainIntegrationsComponentRef,
  BrainIntegrationsEditorStatus,
  BrainIntegrationsSetRequest,
  BrainIntegrationsSetResult,
  BrainIntegrationsStatus,
  IntegrationsEditorState,
  McpWiringEditorId,
} from '../shared/ipc-channels.ts';
import { createHandler } from '../shared/ipc-handler.ts';
import {
  classifyEditorState,
  type EditorPresenceProbes,
  safeDetectedEditors,
} from './integrations-settings.ts';
import { logIpcError } from './ipc-log.ts';

export interface BrainIntegrationsCliSurface {
  allEditorIds: readonly McpWiringEditorId[];
  editorLabel(id: McpWiringEditorId): string;
  projectConfigPath(id: McpWiringEditorId, brainDir: string): string | null;
  entryLocator(id: McpWiringEditorId): string;
  classifyExistingProjectMcpConfig(
    id: McpWiringEditorId,
    brainDir: string,
    brainPath: string,
  ): McpEntryClassification;
  isOwnEntry(entry: unknown): boolean;
  writeProjectMcpConfig(opts: { id: McpWiringEditorId; projectDir: string; projectPath: string }): {
    action: 'written' | 'overwritten' | 'declined' | 'failed';
    reason?: McpDeclineReason;
    error?: string;
  };
  removeProjectMcpEntry(
    id: McpWiringEditorId,
    brainDir: string,
    brainPath: string,
  ): McpRemoveOutcome;
}

interface BrainIntegrationsLogger {
  warn(msg: string, ctx?: object): void;
  event(payload: { event: string; [k: string]: unknown }): void;
}

const DEFAULT_LOGGER: BrainIntegrationsLogger = {
  warn: (msg, ctx) => console.warn('[brain-integrations-settings]', msg, ctx ?? ''),
  event: (payload) => console.warn(JSON.stringify(payload)),
};

interface IpcMainLike extends Pick<IpcMain, 'handle' | 'removeHandler'> {}

export interface RegisterBrainIntegrationsSettingsOpts {
  available: boolean;
  ipcMain: IpcMainLike;
  cli: BrainIntegrationsCliSurface;
  probeEditorPresence: () => Promise<EditorPresenceProbes>;
  resolveProjectDir(event: IpcMainInvokeEvent): string | null;
  tildify?(path: string): string;
  logger?: BrainIntegrationsLogger;
}

export interface BrainIntegrationsSettingsHandle {
  destroy(): void;
}

export function registerBrainIntegrationsSettings(
  opts: RegisterBrainIntegrationsSettingsOpts,
): BrainIntegrationsSettingsHandle {
  const {
    available,
    ipcMain,
    cli,
    probeEditorPresence,
    resolveProjectDir: resolveBrainDir,
    tildify = (p) => p,
    logger = DEFAULT_LOGGER,
  } = opts;

  function computeEditorStatuses(
    brainDir: string,
    detected: ReadonlySet<McpWiringEditorId>,
  ): BrainIntegrationsEditorStatus[] {
    const statuses: BrainIntegrationsEditorStatus[] = [];
    for (const id of cli.allEditorIds) {
      const brainPath = cli.projectConfigPath(id, brainDir);
      if (brainPath === null) continue;
      let state: IntegrationsEditorState;
      try {
        state = classifyEditorState(
          cli.classifyExistingProjectMcpConfig(id, brainDir, brainPath),
          cli.isOwnEntry,
        );
      } catch (err) {
        logger.warn('project editor classify failed', {
          projectDir: brainDir,
          id,
          err,
        });
        state = 'unmanageable';
      }
      statuses.push({
        id,
        label: cli.editorLabel(id),
        detected: detected.has(id),
        state,
        configPath: relative(brainDir, brainPath),
        entryLocator: cli.entryLocator(id),
      });
    }
    return statuses;
  }

  async function computeStatus(brainDir: string | null): Promise<BrainIntegrationsStatus> {
    if (brainDir === null) {
      return { available, hasBrain: false, brainDir: null, editors: [] };
    }
    let editors: BrainIntegrationsEditorStatus[];
    try {
      editors = computeEditorStatuses(brainDir, await safeDetectedEditors(probeEditorPresence));
    } catch (err) {
      logger.warn('project editor statuses failed', {
        projectDir: brainDir,
        err,
      });
      editors = [];
    }
    return { available, hasBrain: true, brainDir: tildify(brainDir), editors };
  }

  async function setEditor(
    brainDir: string,
    id: McpWiringEditorId,
    enabled: boolean,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const label = cli.editorLabel(id);
    const brainPath = cli.projectConfigPath(id, brainDir);
    if (brainPath === null) {
      return { ok: false, error: `${label} has no project-scope MCP config.` };
    }
    if (enabled) {
      let result: ReturnType<BrainIntegrationsCliSurface['writeProjectMcpConfig']>;
      try {
        result = cli.writeProjectMcpConfig({ id, projectDir: brainDir, projectPath: brainPath });
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      switch (result.action) {
        case 'written':
        case 'overwritten':
          logger.event({ event: 'brain-integrations-editor-installed', editor: id });
          return { ok: true };
        case 'declined':
          return {
            ok: false,
            error: `Couldn't safely edit ${label}'s project config — it was left unchanged.`,
          };
        default:
          return {
            ok: false,
            error: `Couldn't add OpenKnowledge to ${label}${result.error ? ` (${result.error})` : ''}.`,
          };
      }
    }
    let outcome: McpRemoveOutcome;
    try {
      outcome = cli.removeProjectMcpEntry(id, brainDir, brainPath);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    switch (outcome.kind) {
      case 'removed':
      case 'not-present':
        logger.event({
          event: 'brain-integrations-editor-removed',
          editor: id,
          outcome: outcome.kind,
          ...(outcome.kind === 'removed' && outcome.trustDetail
            ? { path: brainPath, trust: outcome.trust, trustDetail: outcome.trustDetail }
            : {}),
        });
        return { ok: true };
      case 'left-foreign':
        return {
          ok: false,
          error: `The ${currentMcpServerName()} entry in ${label}'s project config isn't one OpenKnowledge wrote — it was left unchanged. Remove it manually if you no longer want it.`,
        };
      case 'declined':
        return {
          ok: false,
          error: `Couldn't safely edit ${label}'s project config — it was left unchanged.`,
        };
    }
  }

  async function applyComponent(
    brainDir: string | null,
    request: BrainIntegrationsSetRequest,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!available) {
      return { ok: false, error: "Managing a brain's AI tools is unavailable in this build." };
    }
    if (brainDir === null) {
      return { ok: false, error: 'No brain is open in this window.' };
    }
    const component = request?.component as BrainIntegrationsComponentRef | undefined;
    const enabled = request?.enabled === true;
    if (component?.kind === 'editor') {
      if (!cli.allEditorIds.includes(component.id)) {
        return { ok: false, error: 'Unknown editor.' };
      }
      return setEditor(brainDir, component.id, enabled);
    }
    return { ok: false, error: 'Unknown component.' };
  }

  let mutationChain: Promise<unknown> = Promise.resolve();

  function dispatchSet(
    brainDir: string | null,
    request: BrainIntegrationsSetRequest,
  ): Promise<BrainIntegrationsSetResult> {
    const run = mutationChain.then(async (): Promise<BrainIntegrationsSetResult> => {
      let result: { ok: true } | { ok: false; error: string };
      try {
        result = await applyComponent(brainDir, request);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!result.ok) {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:brain-integrations:dispatch',
          reason: 'set-component-refused',
          handler: 'projectIntegrationsDispatch',
          cause: { component: request?.component?.kind ?? 'unknown', error: result.error },
        });
        return { ok: false, error: result.error, status: await computeStatus(brainDir) };
      }
      return { ok: true, status: await computeStatus(brainDir) };
    });
    mutationChain = run.catch(() => {});
    return run;
  }

  const register = createHandler(ipcMain as IpcMain);
  register('ok:brain-integrations:dispatch', async (event, request) => {
    let brainDir: string | null;
    try {
      brainDir = resolveBrainDir(event);
    } catch (err) {
      logger.warn('resolveProjectDir threw', {
        err,
      });
      brainDir = null;
    }
    if (request?.kind === 'set') return dispatchSet(brainDir, request);
    return computeStatus(brainDir);
  });

  let destroyed = false;
  return {
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      try {
        ipcMain.removeHandler('ok:brain-integrations:dispatch');
      } catch (err) {
        logger.warn('removeHandler(ok:brain-integrations:dispatch) threw', {
          err,
        });
      }
    },
  };
}

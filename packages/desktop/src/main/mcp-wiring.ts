import {
  existsSync as fsExistsSync,
  mkdirSync as fsMkdirSync,
  readFileSync as fsReadFileSync,
  renameSync as fsRenameSync,
  unlinkSync as fsUnlinkSync,
  writeFileSync as fsWriteFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  buildMcpConfigDeclineEvent,
  type EditorMcpTarget,
  editorConfigPathDisplay,
  editorEntryLocator,
  isEntryUpToDate,
  type McpDeclineReason,
  type McpEntryClassification,
  prepareUserSkillSetup,
} from '@inkeep/openknowledge';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import type { StartAtLogin, StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import { ControlError, openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { DESKTOP_VARIANT } from '../shared/desktop-variant.ts';
import type {
  McpWiringConfirmRequest,
  McpWiringConfirmResult,
  McpWiringEditorDetection,
  McpWiringEditorId,
  McpWiringGlobalSkillDescriptor,
  McpWiringPathInstallDescriptor,
  McpWiringSkipResult,
} from '../shared/ipc-channels.ts';
import { createHandler } from '../shared/ipc-handler.ts';
import { type SendableWebContents, sendToRenderer } from '../shared/ipc-send.ts';
import { CLOUD_FIRST_RUN_VERSION, MCP_STATUS_FILE_NAME } from '../shared/mcp-status-marker.ts';
import { classifyInstallShape } from './install-shape.ts';
import { logIpcError } from './ipc-log.ts';

export type McpStatusMarker = (
  | {
      configured: true;
      configuredAt: string;
      editors: string[];
    }
  | {
      configured: false;
      skippedAt: string;
    }
) & { firstRunVersion?: number };

export interface McpWiringFsOps {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, content: string): void;
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  renameSync(oldPath: string, newPath: string): void;
  unlinkSync(path: string): void;
}

const defaultFsOps: McpWiringFsOps = {
  existsSync: (path) => fsExistsSync(path),
  readFileSync: (path, encoding) => fsReadFileSync(path, encoding),
  writeFileSync: (path, content) => {
    fsWriteFileSync(path, content);
  },
  mkdirSync: (path, options) => {
    fsMkdirSync(path, options);
  },
  renameSync: (oldPath, newPath) => {
    fsRenameSync(oldPath, newPath);
  },
  unlinkSync: (path) => {
    fsUnlinkSync(path);
  },
};

function mcpStatusMarkerPath(home: string): string {
  return join(openKnowledgeUserHomeDir(home), MCP_STATUS_FILE_NAME);
}

export function readMcpStatusMarker(
  home: string,
  fs: McpWiringFsOps = defaultFsOps,
): McpStatusMarker | null {
  const path = mcpStatusMarkerPath(home);
  if (!fs.existsSync(path)) return null;
  let raw: string;
  try {
    raw = fs.readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isValidMarker(parsed)) return null;
  if (parsed.configured && parsed.editors.length === 0)
    return {
      configured: false,
      skippedAt: parsed.configuredAt,
      ...(parsed.firstRunVersion === undefined ? {} : { firstRunVersion: parsed.firstRunVersion }),
    };
  return parsed;
}

function isValidMarker(value: unknown): value is McpStatusMarker {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.firstRunVersion !== undefined && typeof v.firstRunVersion !== 'number') return false;
  if (v.configured === true) {
    return (
      typeof v.configuredAt === 'string' &&
      Array.isArray(v.editors) &&
      v.editors.every((e) => typeof e === 'string')
    );
  }
  if (v.configured === false) {
    return typeof v.skippedAt === 'string';
  }
  return false;
}

export function writeMcpStatusMarker(
  home: string,
  status: McpStatusMarker,
  fs: McpWiringFsOps = defaultFsOps,
): void {
  const path = mcpStatusMarkerPath(home);
  fs.mkdirSync(dirname(path), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(path), { home: home }),
  });
  const tmpPath = `${path}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(status, null, 2)}\n`);
  try {
    fs.renameSync(tmpPath, path);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

function formatPartialFailureMessage(
  failures: ReadonlyArray<{ editorId: string; error?: string }>,
  totalCount: number,
): string {
  const okCount = totalCount - failures.length;
  const detail = failures.map((f) => `${f.editorId}${f.error ? `: ${f.error}` : ''}`).join('; ');
  const summary =
    failures.length === 1
      ? `Couldn't add MCP to ${detail}.`
      : `${failures.length} of ${totalCount} MCP writes failed (${detail}).`;
  const successHint = okCount > 0 ? ` ${okCount} succeeded.` : '';
  return `${summary}${successHint} The dialog will reappear on next launch so you can retry.`;
}

function isPermittedSender(
  event: Pick<IpcMainInvokeEvent, 'sender'>,
  capturedSenderId: number | null,
): boolean {
  if (capturedSenderId === null) return false;
  return event.sender.id === capturedSenderId;
}

interface IpcMainLike extends Pick<IpcMain, 'handle' | 'removeHandler'> {}

export interface McpWiringDispatchTarget extends SendableWebContents {
  readonly id: number;
  once(event: 'destroyed', listener: () => void): unknown;
  removeListener(event: 'destroyed', listener: () => void): unknown;
}

export interface McpWiringCliSurface {
  detectInstalledEditors(cwd: string, home?: string): McpWiringEditorId[];
  writeUserMcpConfigs(opts: {
    editors: McpWiringEditorId[];
    home?: string;
    pruneOnly?: boolean;
  }): Promise<
    Array<{
      editorId: McpWiringEditorId;
      label: string;
      action:
        | 'written'
        | 'overwritten'
        | 'skipped-missing'
        | 'skipped-flag'
        | 'failed'
        | 'declined';
      configPath: string;
      serverName: string;
      error?: string;
      declineReason?: McpDeclineReason;
    }>
  >;
  readExistingMcpEntry(editorId: McpWiringEditorId, home: string): Record<string, unknown> | null;
  classifyExistingMcpEntry(editorId: McpWiringEditorId, home: string): McpEntryClassification;
  allEditorIds: readonly McpWiringEditorId[];
  editorTargets: Record<McpWiringEditorId, EditorMcpTarget>;
}

export interface McpWiringPathInstallSurface {
  computeDescriptor(): McpWiringPathInstallDescriptor;
  applyConsent(
    status: 'granted' | 'declined',
  ): Promise<{ ok: true } | { ok: false; error: string; partial?: true }>;
}

export interface McpWiringSkillsSurface {
  readonly descriptors: readonly McpWiringGlobalSkillDescriptor[];
  applyConsent(
    enabledBundleIds: readonly string[],
  ): { ok: true; kept: readonly string[] } | { ok: false; error: string };
}

export function prepareFirstRunSkills(home: string): McpWiringSkillsSurface {
  const { apply, ...skill } = prepareUserSkillSetup(home);
  const id = 'discovery';
  return {
    descriptors: [{ id, ...skill }],
    applyConsent: (enabled) => apply(enabled.includes(id)),
  };
}

interface McpWiringLogger {
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
  event(payload: { event: string; severity: 'info' | 'warn'; [k: string]: unknown }): void;
}

const DEFAULT_LOGGER: McpWiringLogger = {
  info: (msg, ctx) => console.info('[mcp-wiring]', msg, ctx ?? ''),
  warn: (msg, ctx) => console.warn('[mcp-wiring]', msg, ctx ?? ''),
  error: (msg, ctx) => console.error('[mcp-wiring]', msg, ctx ?? ''),
  event: (payload) =>
    (payload.severity === 'warn' ? console.warn : console.info)(JSON.stringify(payload)),
};

interface RunMcpWiringOpts {
  isPackaged: boolean;
  executablePath: string;
  home: string;
  platform: 'darwin' | 'win32' | 'linux' | string;
  env?: Record<string, string | undefined>;
  ipcMain: IpcMainLike;
  cli: McpWiringCliSurface;
  forceEnv?: string | null | undefined;
  reclaimDisableEnv?: string | null | undefined;
  forceShow?: boolean;
  immediateDispatchTarget?: McpWiringDispatchTarget;
  fs?: McpWiringFsOps;
  now?: () => Date;
  logger?: McpWiringLogger;
}

export interface RunMcpWiringFirstLaunchOpts extends RunMcpWiringOpts {
  pathInstall: McpWiringPathInstallSurface;
  prepareSkills(home: string): McpWiringSkillsSurface;
  showIconAndStartAtLogin?: {
    readonly hasIconProgram: boolean;
    readonly iconPlace: () => Promise<BackgroundHostIconPlace | null>;
    readonly showIcon: () => Promise<void>;
    readonly startAtLogin: (chosen: StartAtLoginChoice) => Promise<StartAtLogin>;
  };
}

export interface RunMcpWiringHandle {
  destroy(): void;
  readonly armed: boolean;
}

export function runMcpWiringOnFirstLaunch(opts: RunMcpWiringFirstLaunchOpts): RunMcpWiringHandle {
  const {
    isPackaged,
    executablePath,
    home,
    platform,
    ipcMain,
    cli,
    pathInstall,
    prepareSkills,
    forceEnv,
    reclaimDisableEnv,
    forceShow = false,
    immediateDispatchTarget,
    fs,
    now,
    logger = DEFAULT_LOGGER,
  } = opts;
  const nowDate = (): Date => (now ? now() : new Date());
  const inertHandle: RunMcpWiringHandle = { destroy() {}, armed: false };
  const showIconAndStartAtLogin =
    isPackaged && !forceShow && opts.showIconAndStartAtLogin?.hasIconProgram
      ? opts.showIconAndStartAtLogin
      : undefined;

  if (reclaimDisableEnv === '1') {
    logger.info('skip — OPENKNOWLEDGE_RECLAIM_DISABLE is set');
    return inertHandle;
  }

  if (!isPackaged && forceEnv !== '1') {
    logger.info('skip — app not packaged and OK_M6B_FORCE not set');
    return inertHandle;
  }

  const firstLaunchShape = classifyInstallShape(platform, executablePath, opts.env ?? process.env);
  if (firstLaunchShape.kind === 'appimage') {
    logger.info('skip — AppImage launch (ephemeral mount path; MCP wiring declines)');
    return inertHandle;
  }
  if (firstLaunchShape.kind === 'unsupported') {
    logger.warn('skip — executablePath does not match a supported packaged install layout', {
      executablePath,
      platform,
    });
    return inertHandle;
  }

  const marker = readMcpStatusMarker(home, fs);
  const answered = marker !== null && marker.firstRunVersion === CLOUD_FIRST_RUN_VERSION;
  if (answered && !forceShow) {
    logger.info('skip — marker present', { configured: marker.configured });
    return inertHandle;
  }
  if (marker !== null && forceShow) {
    logger.info('forceShow — ignoring prior marker', { configured: marker.configured });
  } else if (marker !== null) {
    logger.info('marker predates this first run — showing it once', {
      configured: marker.configured,
    });
  }
  const answeredStamp = { firstRunVersion: CLOUD_FIRST_RUN_VERSION };

  const verifiedEditors: McpWiringEditorId[] = [];
  let detections: McpWiringEditorDetection[];
  try {
    const detectedIds = new Set<McpWiringEditorId>(cli.detectInstalledEditors('', home));
    const globalScopeIds = cli.allEditorIds.filter(
      (id) => cli.editorTargets[id]?.scope === 'global',
    );
    detections = globalScopeIds.map((id) => {
      const target = cli.editorTargets[id];
      if (!target) {
        throw new Error(`editorTargets missing entry for id=${id}`);
      }
      let willReplace = false;
      try {
        const existing = cli.readExistingMcpEntry(id, home);
        if (existing !== null) {
          willReplace = true;
          if (isEntryUpToDate(existing)) verifiedEditors.push(id);
        }
      } catch (err) {
        logger.info('willReplace probe failed for editor', {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return {
        id,
        label: target.label,
        detected: detectedIds.has(id),
        willReplace,
        configPath: editorConfigPathDisplay(target, home),
        entryLocator: editorEntryLocator(target),
      };
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('detection failed — wiring inert for this boot', { err });
    logger.event({ event: 'mcp-wiring-detect-failed', severity: 'warn', error: message });
    return inertHandle;
  }

  let pathDescriptor: McpWiringPathInstallDescriptor;
  try {
    pathDescriptor = pathInstall.computeDescriptor();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('path-install descriptor failed — PATH row hidden for this boot', { err });
    logger.event({ event: 'mcp-wiring-path-descriptor-failed', severity: 'warn', error: message });
    pathDescriptor = { shellDetected: false, rcFilesToTouch: [], alreadyInstalled: false };
  }

  let skills: McpWiringSkillsSurface | undefined;
  try {
    skills = prepareSkills(home);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error('skill descriptors failed — skill rows hidden for this boot', { err });
    logger.event({
      event: 'mcp-wiring-skill-descriptors-failed',
      severity: 'warn',
      error: message,
    });
  }
  const skillDescriptors = skills?.descriptors ?? [];

  let handled = false;
  let destroyed = false;

  let capturedSenderId: number | null = null;
  const mountedTargets = new Map<
    number,
    { target: McpWiringDispatchTarget; onDestroyed: () => void }
  >();

  const runAttempt = async <R extends { ok: boolean }>(
    senderId: number,
    attempt: () => Promise<R>,
  ): Promise<R> => {
    handled = true;
    const result = await attempt();
    if (result.ok) return result;
    handled = false;
    if (capturedSenderId === null) offerDialogToMountedWindow(senderId);
    return result;
  };

  const confirmHandler = async (
    event: IpcMainInvokeEvent,
    request: McpWiringConfirmRequest,
  ): Promise<McpWiringConfirmResult> => {
    if (!isPermittedSender(event, capturedSenderId)) {
      logger.warn('rejecting confirm — sender is not the renderer that received show', {
        capturedSenderId,
        gotSenderId: event.sender.id,
      });
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:confirm',
        reason: 'sender-mismatch',
        handler: 'mcpWiringConfirm',
        cause: { capturedSenderId, gotSenderId: event.sender.id },
      });
      return {
        ok: false,
        error: 'Consent must come from the window that displayed the dialog.',
      };
    }
    if (handled) return { ok: true };
    return runAttempt(event.sender.id, () => applyConfirm(request));
  };

  const applyEditors = async (
    editorsToWrite: McpWiringEditorId[],
  ): Promise<{ ok: true; editors: McpWiringEditorId[] } | { ok: false; error: string }> => {
    if (editorsToWrite.length === 0) return { ok: true, editors: [] };
    let results: Awaited<ReturnType<McpWiringCliSurface['writeUserMcpConfigs']>>;
    try {
      results = await cli.writeUserMcpConfigs({ editors: editorsToWrite, home });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('writeUserMcpConfigs threw — marker not written', { err });
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:confirm',
        reason: 'write-mcp-configs-threw',
        handler: 'mcpWiringConfirm',
        cause: err,
      });
      return { ok: false, error: message };
    }

    const failedResults = results.filter((r) => r.action === 'failed');
    for (const r of failedResults) {
      logger.event({
        event: 'mcp-wiring-write-failed',
        severity: 'warn',
        editor: r.editorId,
        configPath: r.configPath,
        error: r.error ?? null,
      });
    }
    for (const r of results) {
      if (r.action !== 'declined') continue;
      logger.event({
        severity: 'warn',
        ...buildMcpConfigDeclineEvent({
          scope: 'user',
          surface: 'desktop-firstlaunch',
          editorId: r.editorId,
          reason: r.declineReason ?? 'unparseable',
        }),
      });
    }
    if (failedResults.length > 0) {
      logger.info('partial failure — marker not written; dialog will re-fire next boot');
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:confirm',
        reason: 'partial-write-failure',
        handler: 'mcpWiringConfirm',
        cause: {
          failedCount: failedResults.length,
          totalCount: results.length,
          failures: failedResults.map((r) => ({
            editor: r.editorId,
            configPath: r.configPath,
            error: r.error ?? null,
          })),
        },
      });
      return {
        ok: false,
        error: formatPartialFailureMessage(failedResults, results.length),
      };
    }

    return {
      ok: true,
      editors: results
        .filter((r) => r.action === 'written' || r.action === 'overwritten')
        .map((r) => r.editorId),
    };
  };

  const applyConfirm = async (
    request: McpWiringConfirmRequest,
  ): Promise<McpWiringConfirmResult> => {
    if (
      !Array.isArray(request?.editorIds) ||
      !request.editorIds.every((id) => cli.allEditorIds.includes(id)) ||
      new Set(request.editorIds).size !== request.editorIds.length
    ) {
      return { ok: false, error: 'Choose an available editor or clear the selection.' };
    }
    const selected = request.editorIds.filter((id) =>
      detections.some((d) => d.id === id && d.detected),
    );
    if (request.editorIds.length > 0 && selected.length === 0)
      return { ok: false, error: 'No selected editor is available.' };
    const editorResult = await applyEditors(selected);
    const pathDecision =
      request?.pathInstall === true
        ? ('granted' as const)
        : request?.pathInstall === false
          ? ('declined' as const)
          : null;
    if (pathDecision !== null) {
      let pathResult: Awaited<ReturnType<McpWiringPathInstallSurface['applyConsent']>>;
      try {
        pathResult = await pathInstall.applyConsent(pathDecision);
      } catch (err) {
        pathResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!pathResult.ok) {
        logger.event({
          event: 'mcp-wiring-path-consent-failed',
          severity: 'warn',
          decision: pathDecision,
          error: pathResult.error,
        });
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:mcp-wiring:confirm',
          reason: 'path-consent-failed',
          handler: 'mcpWiringConfirm',
          cause: { decision: pathDecision, error: pathResult.error },
        });
        return {
          ok: false,
          error:
            pathDecision === 'granted'
              ? `Couldn't add ${DESKTOP_VARIANT.cliCommandName} to your PATH (${pathResult.error}). The dialog will reappear on next launch so you can retry.`
              : `Couldn't record your PATH preference (${pathResult.error}). The dialog will reappear on next launch so you can retry.`,
        };
      } else {
        logger.info('path consent applied', { decision: pathDecision });
      }
    }

    let skillsEnabled = false;
    let skillCopiesKept: readonly string[] = [];
    if (skills && skillDescriptors.length > 0 && Array.isArray(request?.skills)) {
      const offeredIds = new Set(skillDescriptors.map((d) => d.id));
      const enabledIds = request.skills.filter((id) => offeredIds.has(id));
      skillsEnabled = enabledIds.length > 0;
      let skillResult: ReturnType<McpWiringSkillsSurface['applyConsent']>;
      try {
        skillResult = skills.applyConsent(enabledIds);
      } catch (err) {
        skillResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!skillResult.ok) {
        logger.event({
          event: 'mcp-wiring-skill-consent-failed',
          severity: 'warn',
          error: skillResult.error,
        });
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:mcp-wiring:confirm',
          reason: 'skill-consent-failed',
          handler: 'mcpWiringConfirm',
          cause: { error: skillResult.error },
        });
        return {
          ok: false,
          error: `Couldn't apply your skill choices (${skillResult.error}). The dialog will reappear on next launch so you can retry.`,
        };
      }
      for (const d of skillDescriptors) {
        logger.event({
          event: enabledIds.includes(d.id)
            ? 'mcp-wiring-skill-consent-granted'
            : 'mcp-wiring-skill-consent-declined',
          severity: 'info',
          bundle: d.id,
        });
      }
      logger.info('skill consent applied', { enabled: enabledIds });
      skillCopiesKept = skillResult.kept;
    }

    if (!editorResult.ok) {
      await applyBackground(request);
      return editorResult;
    }
    const prior = readMcpStatusMarker(home, fs);
    const configuredEditors = [
      ...new Set([
        ...(prior?.configured ? prior.editors : verifiedEditors),
        ...editorResult.editors,
      ]),
    ];
    try {
      if (request.editorIds.length > 0 || prior?.firstRunVersion !== CLOUD_FIRST_RUN_VERSION) {
        writeMcpStatusMarker(
          home,
          configuredEditors.length === 0
            ? { configured: false, skippedAt: nowDate().toISOString(), ...answeredStamp }
            : {
                configured: true,
                configuredAt: prior?.configured ? prior.configuredAt : nowDate().toISOString(),
                editors: configuredEditors,
                ...answeredStamp,
              },
          fs,
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('marker write failed', { err });
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:confirm',
        reason: 'marker-write-failed',
        handler: 'mcpWiringConfirm',
        cause: err,
      });
      return { ok: false, error: message };
    }

    logger.info('configured', { editors: configuredEditors });
    logger.event({
      event: 'first_run.finished',
      severity: 'info',
      terminal:
        pathDecision === 'granted' || (pathDecision === null && pathDescriptor.alreadyInstalled),
      discovery: skillsEnabled,
      globalMcp: editorResult.editors.length > 0,
    });
    const finished = await applyBackground(request);
    return finished.ok && skillCopiesKept.length > 0 ? { ...finished, skillCopiesKept } : finished;
  };

  const applyBackground = async (
    request: McpWiringConfirmRequest,
  ): Promise<McpWiringConfirmResult> => {
    const result: { ok: true } = { ok: true };
    if (showIconAndStartAtLogin && request?.showIconAndStartAtLogin === true) {
      const notApplied = (part: 'icon' | 'start-at-login', err: unknown) => {
        logIpcError({
          event: 'ipc.error',
          channel: 'ok:mcp-wiring:confirm',
          reason: err instanceof ControlError ? err.code : 'unexpected',
          handler: 'mcpWiringConfirm',
          details: { notApplied: part },
          cause: err,
        });
        return { ...result, showIconAndStartAtLoginNotApplied: part };
      };
      try {
        await showIconAndStartAtLogin.showIcon();
      } catch (err) {
        return notApplied('icon', err);
      }
      let startAtLogin: StartAtLogin;
      try {
        startAtLogin = await showIconAndStartAtLogin.startAtLogin(
          (await showIconAndStartAtLogin.iconPlace()) === 'none' ? 'app' : 'background',
        );
      } catch (err) {
        return notApplied('start-at-login', err);
      }
      if (startAtLogin.system === 'needs_approval')
        return { ...result, showIconAndStartAtLoginNotApplied: 'start-at-login-held' };
    }
    return result;
  };

  const skipHandler = async (event: IpcMainInvokeEvent): Promise<McpWiringSkipResult> => {
    if (!isPermittedSender(event, capturedSenderId)) {
      logger.warn('rejecting skip — sender is not the renderer that received show', {
        capturedSenderId,
        gotSenderId: event.sender.id,
      });
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:skip',
        reason: 'sender-mismatch',
        handler: 'mcpWiringSkip',
        cause: { capturedSenderId, gotSenderId: event.sender.id },
      });
      return {
        ok: false,
        error: 'Consent must come from the window that displayed the dialog.',
      };
    }
    if (handled) return { ok: true };
    return runAttempt(event.sender.id, recordSkip);
  };

  const recordSkip = async (): Promise<McpWiringSkipResult> => {
    try {
      writeMcpStatusMarker(
        home,
        {
          configured: false,
          skippedAt: nowDate().toISOString(),
          ...answeredStamp,
        },
        fs,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error('skip-marker write failed', { err });
      logIpcError({
        event: 'ipc.error',
        channel: 'ok:mcp-wiring:skip',
        reason: 'skip-marker-write-failed',
        handler: 'mcpWiringSkip',
        cause: err,
      });
      return {
        ok: false,
        error: `Could not record your preference (${message}). The consent dialog may reappear on next launch.`,
      };
    }
    logger.info('skipped');
    logger.event({
      event: 'first_run.finished',
      severity: 'info',
      outcome: 'skipped',
      terminal: false,
      discovery: false,
      globalMcp: false,
    });
    return { ok: true };
  };

  const dispatchShowAndBind = (target: McpWiringDispatchTarget): boolean => {
    try {
      sendToRenderer(target, 'ok:mcp-wiring:show', {
        origin: forceShow ? 'reconfigure' : 'first-run',
        showIconAndStartAtLoginOffered: showIconAndStartAtLogin !== undefined,
        detectedEditors: detections,
        pathInstall: pathDescriptor,
        globalSkills: skillDescriptors,
      });
      logger.info('dispatched show to renderer', {
        detectedCount: detections.length,
        senderId: target.id,
      });
    } catch (err) {
      logger.error('show dispatch failed — handler remains armed for next renderer', {
        err,
      });
      return false;
    }
    capturedSenderId = target.id;
    if (!forceShow) trackMountedTarget(target);
    return true;
  };

  const offerDialogToMountedWindow = (closedSenderId: number): void => {
    if (handled || destroyed) return;
    logger.info('dialog window closed before consent — re-dispatching show', { closedSenderId });
    for (const { target } of mountedTargets.values()) {
      if (dispatchShowAndBind(target)) return;
    }
    logger.info('armed — waiting for renderer mount-ack', {
      closedSenderId,
      candidateCount: mountedTargets.size,
    });
  };

  const trackMountedTarget = (target: McpWiringDispatchTarget): void => {
    if (mountedTargets.has(target.id)) return;
    const onDestroyed = (): void => {
      mountedTargets.delete(target.id);
      if (capturedSenderId !== target.id) return;
      capturedSenderId = null;
      offerDialogToMountedWindow(target.id);
    };
    mountedTargets.set(target.id, { target, onDestroyed });
    target.once('destroyed', onDestroyed);
  };

  const rendererReadyHandler = (event: IpcMainInvokeEvent): undefined => {
    if (forceShow) {
      if (capturedSenderId === null) dispatchShowAndBind(event.sender);
      return undefined;
    }
    trackMountedTarget(event.sender);
    if (handled) return undefined;
    if (capturedSenderId !== null && capturedSenderId !== event.sender.id) return undefined;
    dispatchShowAndBind(event.sender);
    return undefined;
  };

  const register = createHandler(ipcMain as IpcMain);
  register('ok:mcp-wiring:confirm', confirmHandler);
  register('ok:mcp-wiring:skip', skipHandler);
  register('ok:mcp-wiring:renderer-ready', rendererReadyHandler);

  const immediateDispatched =
    immediateDispatchTarget !== undefined && dispatchShowAndBind(immediateDispatchTarget);

  if (!immediateDispatched) {
    logger.info('armed — waiting for renderer mount-ack', {
      detectedCount: detections.filter((d) => d.detected).length,
    });
  }

  return {
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      for (const { target, onDestroyed } of mountedTargets.values()) {
        target.removeListener('destroyed', onDestroyed);
      }
      try {
        ipcMain.removeHandler('ok:mcp-wiring:confirm');
      } catch (err) {
        logger.warn('removeHandler(confirm) threw', {
          err,
        });
      }
      try {
        ipcMain.removeHandler('ok:mcp-wiring:skip');
      } catch (err) {
        logger.warn('removeHandler(skip) threw', {
          err,
        });
      }
      try {
        ipcMain.removeHandler('ok:mcp-wiring:renderer-ready');
      } catch (err) {
        logger.warn('removeHandler(renderer-ready) threw', {
          err,
        });
      }
    },
    get armed(): boolean {
      return !destroyed;
    },
  };
}

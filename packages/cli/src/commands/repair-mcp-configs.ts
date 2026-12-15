import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { classifyMcpLauncherEntry } from '@inkeep/openknowledge-core';
import {
  DESKTOP_PRODUCTS,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { runsFromNpxCache } from '../brain/cli-install-kind.ts';
import { isOwnPiManagedFileEntry } from '../integrations/pi-extension.ts';
import { isObject } from '../utils/is-object.ts';
import {
  ALL_EDITOR_IDS,
  CHAIN_V2,
  canonicalEntryFor,
  droppedManagedKeys,
  EDITOR_TARGETS,
  type EditorId,
  type EditorMcpTarget,
  entryLaunchesOk,
  isEntryUpToDate,
  unixLauncherPaths,
  userMcpTarget,
} from './editors.ts';
import { moveRetiredMcpServerKeys, retiredKeyMoveDeferred } from './mcp-config-key-move.ts';
import {
  type McpDeclineReason,
  readExistingMcpEntry,
  writeEditorMcpConfig,
} from './mcp-config-write.ts';
import { buildMcpConfigMigrateEvent } from './mcp-migrate-event.ts';

export interface RepairOutcome {
  scope: 'user' | 'project';
  editorId: EditorId;
  configPath: string;
  outcome:
    | 'no-entry'
    | 'canonical'
    | 'repaired'
    | 'deferred'
    | 'foreign'
    | 'prune-unchanged'
    | 'write-failed'
    | 'declined';
  reason?: McpDeclineReason;
  error?: string;
}

export interface RepairResult {
  outcomes: RepairOutcome[];
  repairedCount: number;
}

export interface RepairLogEvent {
  event: string;
  scope?: 'user' | 'project';
  surface?: string;
  editorId?: EditorId | string;
  configPath?: string;
  error?: string;
  priorCommand?: string | null;
  priorArgs?: unknown[] | null;
  reason?: string;
  keys?: readonly string[];
  severity: 'info' | 'warn';
}

export interface RepairContext {
  brainDir: string;
  home?: string;
  logger?: (event: RepairLogEvent) => void;
  systemBundlePaths?: readonly string[];
  loginShell?: string;
  reclaimDisableEnv?: string | null;
}

export function repairMcpConfigs(ctx: RepairContext): RepairResult {
  const logger = ctx.logger ?? defaultLogger;
  const home = ctx.home ?? homedir();
  const outcomes: RepairOutcome[] = [];
  if (ctx.reclaimDisableEnv === '1') {
    logger({ event: 'mcp-config-repair-skipped', severity: 'info', reason: 'reclaim-disabled' });
    return { outcomes, repairedCount: 0 };
  }

  let launcherInstalled: boolean | undefined;
  const editorLacksLauncher = () => {
    if (launcherInstalled === undefined) launcherInstalled = hasInstalledLauncher(home, ctx);
    return !launcherInstalled;
  };

  for (const editorId of ALL_EDITOR_IDS) {
    const target = EDITOR_TARGETS[editorId];
    const userTarget = userMcpTarget(editorId);
    const userConfigPath = safeResolvePath(() => userTarget.configPath('', home));
    const projectPathFn = target.projectConfigPath;
    const projectConfigPath = projectPathFn
      ? safeResolvePath(() => projectPathFn(ctx.brainDir))
      : null;

    const releasedEntryWaits = (entry: unknown) =>
      process.platform !== 'win32' &&
      resolveDesktopProductName() === 'stable' &&
      isReleasedNpmEntry(entry, editorId) &&
      editorLacksLauncher();
    const editorWaits =
      (userConfigPath !== null &&
        retiredKeyMoveDeferred(userTarget, '', home, undefined, releasedEntryWaits)) ||
      (projectConfigPath !== null &&
        retiredKeyMoveDeferred(
          target,
          ctx.brainDir,
          undefined,
          projectConfigPath,
          releasedEntryWaits,
        ));
    const deferMove = (entry: unknown) => editorWaits || releasedEntryWaits(entry);

    if (userConfigPath !== null) {
      outcomes.push(
        repairOne({
          scope: 'user',
          editorId,
          target: userTarget,
          home,
          cwd: '',
          configPath: userConfigPath,
          configPathOverride: undefined,
          logger,
          deferMove,
        }),
      );
    }

    if (projectConfigPath !== null) {
      outcomes.push(
        repairOne({
          scope: 'project',
          editorId,
          target,
          home: undefined,
          cwd: ctx.brainDir,
          configPath: projectConfigPath,
          configPathOverride: projectConfigPath,
          logger,
          deferMove,
        }),
      );
    }
  }

  const repairedCount = outcomes.filter((o) => o.outcome === 'repaired').length;
  return { outcomes, repairedCount };
}

function safeResolvePath(fn: () => string): string | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function isReleasedNpmEntry(entry: unknown, editorId: EditorId): boolean {
  if (!isObject(entry)) return false;
  if (editorId === 'opencode') {
    const argv = entry.command;
    return (
      entry.type === 'local' &&
      Array.isArray(argv) &&
      argv.length === 4 &&
      argv[0] === '/bin/sh' &&
      argv[1] === '-l' &&
      argv[2] === '-c' &&
      argv[3] === CHAIN_V2
    );
  }
  const args = entry.args;
  return (
    entry.command === '/bin/sh' &&
    Array.isArray(args) &&
    args.length === 3 &&
    args[0] === '-l' &&
    args[1] === '-c' &&
    args[2] === CHAIN_V2
  );
}

function installedExecutable(path: string): boolean {
  try {
    if (runsFromNpxCache(path) || runsFromNpxCache(realpathSync(path)) || !statSync(path).isFile())
      return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const EDITOR_LOGIN_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const EDITOR_LOGIN_TIMEOUT_MS = 5000;
const RESOLVED_CLI_PREFIX = 'openknowledge-editor-cli=';

function editorLoginShellCommand(home: string, shell: string, name: string): string | null {
  const result = spawnSync(
    shell,
    [
      '-l',
      '-c',
      `p="$(command -v ${name} 2>/dev/null)" && printf '\\n${RESOLVED_CLI_PREFIX}%s\\n' "$p"`,
    ],
    {
      cwd: '/',
      env: { HOME: home, PATH: EDITOR_LOGIN_PATH },
      encoding: 'utf8',
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: EDITOR_LOGIN_TIMEOUT_MS,
      windowsHide: true,
    },
  );
  if (result.error !== undefined) return null;
  const line = result.stdout
    .split('\n')
    .findLast((candidate) => candidate.startsWith(RESOLVED_CLI_PREFIX));
  return line === undefined ? null : line.slice(RESOLVED_CLI_PREFIX.length);
}

function hasInstalledLauncher(home: string, ctx: RepairContext): boolean {
  const product = DESKTOP_PRODUCTS.stable;
  const { user, system } = unixLauncherPaths(product, home);
  if ([user, ...(ctx.systemBundlePaths ?? system)].some(installedExecutable)) return true;
  const cli = editorLoginShellCommand(home, ctx.loginShell ?? '/bin/sh', product.cliCommandName);
  return cli !== null && isAbsolute(cli) && installedExecutable(cli);
}

interface RepairOneOptions {
  deferMove: (entry: unknown) => boolean;
  scope: 'user' | 'project';
  editorId: EditorId;
  target: EditorMcpTarget;
  home: string | undefined;
  cwd: string;
  configPath: string;
  configPathOverride: string | undefined;
  logger: (event: RepairLogEvent) => void;
}

function repairOne(opts: RepairOneOptions): RepairOutcome {
  const moved = moveRetiredMcpServerKeys(
    opts.target,
    opts.cwd,
    opts.home,
    opts.configPathOverride,
    opts.deferMove,
  );
  if (moved.kind === 'deferred') {
    opts.logger({
      event: 'mcp-config-repair-key-move-deferred',
      severity: 'info',
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      reason: 'no-installed-launcher',
    });
    return {
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      outcome: 'deferred',
    };
  }
  if (moved.kind === 'changed') {
    opts.logger({
      event: 'mcp-config-repair-key-moved',
      severity: 'info',
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      keys: moved.changes.map((change) => `${change.kind}:${change.from}`),
    });
  } else if (moved.kind === 'declined') {
    opts.logger({
      event: 'mcp-config-repair-key-move-declined',
      severity: 'warn',
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      reason: moved.reason,
    });
  }
  const outcome = repairEntry(opts);
  return moved.kind === 'changed' && outcome.outcome === 'canonical'
    ? { ...outcome, outcome: 'repaired' }
    : outcome;
}

function repairEntry(opts: RepairOneOptions): RepairOutcome {
  const base = {
    scope: opts.scope,
    editorId: opts.editorId,
    configPath: opts.configPath,
  } as const;

  const existing = readExistingMcpEntry(opts.target, opts.cwd, opts.home, opts.configPathOverride);

  if (existing === null) {
    return { ...base, outcome: 'no-entry' };
  }

  if (opts.target.format === 'file') {
    if (isEntryUpToDate(existing)) return { ...base, outcome: 'canonical' };
    if (!isOwnPiManagedFileEntry(existing)) {
      opts.logger({
        event: 'mcp-config-repair-skipped-foreign',
        severity: 'info',
        scope: opts.scope,
        editorId: opts.editorId,
        configPath: opts.configPath,
        reason: 'foreign-command',
      });
      return { ...base, outcome: 'foreign', reason: 'foreign-command' };
    }
  } else {
    const launcher = classifyMcpLauncherEntry(existing);
    if (launcher.kind === 'recognized' && launcher.disposition === 'keep') {
      const dropped = droppedManagedKeys(existing, canonicalEntryFor(opts.target, opts.cwd));
      if (dropped.length === 0) return { ...base, outcome: 'canonical' };
      const pruned = finishRepairWrite(
        opts,
        base,
        writeEditorMcpConfig(
          opts.target,
          opts.cwd,
          { mode: 'published', skipAvailabilityCheck: true, pruneOnly: true },
          opts.home,
          opts.configPathOverride,
        ),
      );
      if (pruned.outcome === 'repaired' || pruned.outcome === 'canonical') {
        opts.logger({
          event:
            pruned.outcome === 'repaired'
              ? 'mcp-config-repair-pruned'
              : 'mcp-config-repair-prune-unchanged',
          severity: pruned.outcome === 'repaired' ? 'info' : 'warn',
          scope: opts.scope,
          editorId: opts.editorId,
          configPath: opts.configPath,
          keys: dropped,
        });
      }
      return pruned.outcome === 'canonical' ? { ...base, outcome: 'prune-unchanged' } : pruned;
    }
    if (launcher.kind === 'declined' && (opts.scope === 'project' || !entryLaunchesOk(existing))) {
      opts.logger({
        event: 'mcp-config-repair-skipped-foreign',
        severity: 'info',
        scope: opts.scope,
        editorId: opts.editorId,
        configPath: opts.configPath,
        reason: launcher.reason,
      });
      return { ...base, outcome: 'foreign', reason: launcher.reason };
    }
  }

  opts.logger({
    ...buildMcpConfigMigrateEvent({
      scope: opts.scope,
      surface: 'cli-repair',
      editorId: opts.editorId,
      configPath: opts.configPath,
      priorEntry: existing,
    }),
    severity: 'info',
  });

  return finishRepairWrite(
    opts,
    base,
    writeEditorMcpConfig(
      opts.target,
      opts.cwd,
      { mode: 'published', skipAvailabilityCheck: true },
      opts.home,
      opts.configPathOverride,
    ),
  );
}

function finishRepairWrite(
  opts: RepairOneOptions,
  base: Pick<RepairOutcome, 'scope' | 'editorId' | 'configPath'>,
  result: ReturnType<typeof writeEditorMcpConfig>,
): RepairOutcome {
  if (result.action === 'failed') {
    const error = result.error ?? 'unknown write failure';
    opts.logger({
      event: 'mcp-config-repair-write-failed',
      severity: 'warn',
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      error,
    });
    return { ...base, outcome: 'write-failed', error };
  }

  if (result.action === 'declined') {
    opts.logger({
      event: 'mcp-config-repair-declined',
      severity: 'warn',
      scope: opts.scope,
      editorId: opts.editorId,
      configPath: opts.configPath,
      reason: result.declineReason,
    });
    return { ...base, outcome: 'declined', reason: result.declineReason };
  }

  if (result.action === 'skipped-flag') return { ...base, outcome: 'canonical' };
  return { ...base, outcome: 'repaired' };
}

function defaultLogger(event: RepairLogEvent): void {
  process.stderr.write(`${JSON.stringify(event)}\n`);
}

import {
  agentIdForHandoffTarget,
  sleep as defaultSleep,
  type HostSnapshot,
} from '@inkeep/openknowledge-core';
import type { HANDOFF_DISPATCH_TARGETS } from '@inkeep/openknowledge-core/local-api';
import { LauncherArgumentError } from './acp/launch.ts';
import { observeReadiness } from './agent-registry-gate.ts';
import {
  type CursorSpawnInvocation,
  isPathWithinDir,
  resolveCursorBinaryDefault,
  resolveCursorSpawnInvocation,
} from './cursor-launch.ts';
import { createOsProbe, type InstalledAgentScheme } from './handoff-api.ts';
import { getLogger } from './logger.ts';
import {
  type SpawnDetachedOptions,
  type SpawnDetachedOutcome,
  spawnDetached as spawnDetachedReal,
} from './spawn-detached.ts';

const log = getLogger('handoff-dispatch');

const SPAWN_TIMEOUT_MS = 2_000;
const WHICH_TIMEOUT_MS = 500;
const QUIT_SETTLE_MS = 3_000;
const APP_BUNDLE_SETTLE_MS = 5_000;
const CURSOR_SETTLE_MS = 1_500;

type HandoffDispatchTarget = (typeof HANDOFF_DISPATCH_TARGETS)[number];

type SpawnDetachedFailure = Extract<SpawnDetachedOutcome, { ok: false }>['reason'];

type Recipe =
  | {
      readonly type: 'app-bundle';
      readonly appName: 'Claude' | 'Codex';
      readonly urlScheme: 'claude:' | 'codex:';
      readonly probeScheme: InstalledAgentScheme;
      readonly quitFirst: boolean;
    }
  | {
      readonly type: 'cli-binary';
      readonly binaryName: 'cursor';
      readonly urlScheme: 'cursor:';
    };

const RECIPES = {
  'claude-code': {
    type: 'app-bundle',
    appName: 'Claude',
    urlScheme: 'claude:',
    probeScheme: 'claude',
    quitFirst: false,
  },
  codex: {
    type: 'app-bundle',
    appName: 'Codex',
    urlScheme: 'codex:',
    probeScheme: 'codex',
    quitFirst: true,
  },
  cursor: {
    type: 'cli-binary',
    binaryName: 'cursor',
    urlScheme: 'cursor:',
  },
} as const satisfies Record<HandoffDispatchTarget, Recipe>;

export interface HandoffDispatchDeps {
  readonly contentDir: string;
  readonly platform: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly spawnDetached?: (
    exec: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
    options?: SpawnDetachedOptions,
  ) => Promise<SpawnDetachedOutcome>;
  readonly resolveCursorBinary?: (timeoutMs: number) => Promise<string | null>;
  readonly isSchemeRegistered?: (scheme: InstalledAgentScheme) => Promise<boolean>;
  readonly hostSnapshot?: () => Promise<HostSnapshot>;
}

export type { SpawnDetachedOutcome as SpawnOutcome } from './spawn-detached.ts';

export interface HandoffDispatchRequest {
  readonly target: HandoffDispatchTarget;
  readonly url: string;
  readonly workspacePath?: string;
}

export type HandoffDispatchResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'invalid-request'; readonly message: string }
  | { readonly ok: false; readonly reason: 'path-escape' }
  | {
      readonly ok: false;
      readonly reason: 'not-installed' | 'timeout' | 'spawn-error';
      readonly target: HandoffDispatchTarget;
      readonly message: string;
    };

const NOT_INSTALLED_MESSAGE = 'Required binary or application not found.';

function spawnFailure(
  target: HandoffDispatchTarget,
  reason: SpawnDetachedFailure,
): HandoffDispatchResult {
  switch (reason) {
    case 'not-installed':
      return { ok: false, reason, target, message: NOT_INSTALLED_MESSAGE };
    case 'timeout':
      return { ok: false, reason, target, message: `Opening ${target} did not finish in time.` };
    case 'spawn-error':
      return { ok: false, reason, target, message: `Opening ${target} failed.` };
    default:
      throw new Error(`Unhandled spawn reason: ${String(reason satisfies never)}`);
  }
}

export async function runHandoffDispatch(
  request: HandoffDispatchRequest,
  deps: HandoffDispatchDeps,
): Promise<HandoffDispatchResult> {
  const { target, url, workspacePath } = request;
  const recipe = RECIPES[target];
  if (!url.startsWith(recipe.urlScheme)) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: `URL scheme must be ${recipe.urlScheme} for target ${target}.`,
    };
  }

  const sleep = deps.sleep ?? defaultSleep;
  const spawnDetached = deps.spawnDetached ?? spawnDetachedReal;
  const isSchemeRegistered = deps.isSchemeRegistered ?? createOsProbe(deps.platform);

  await observeReadiness({
    site: 'deep-link',
    agentId: agentIdForHandoffTarget(target) ?? target,
    mode: 'external',
    log,
    snapshot: deps.hostSnapshot,
  });

  if (recipe.type === 'app-bundle') {
    if (deps.platform === 'darwin') {
      if (recipe.quitFirst) {
        await spawnDetached(
          '/usr/bin/osascript',
          ['-e', `tell application "${recipe.appName}" to quit`],
          SPAWN_TIMEOUT_MS,
        ).catch(() => undefined);
        await sleep(QUIT_SETTLE_MS);
      }

      const activate = await spawnDetached(
        '/usr/bin/open',
        ['-a', recipe.appName],
        SPAWN_TIMEOUT_MS,
      );
      if (!activate.ok) return spawnFailure(target, activate.reason);
      await sleep(APP_BUNDLE_SETTLE_MS);
    } else if (!(await isSchemeRegistered(recipe.probeScheme))) {
      return { ok: false, reason: 'not-installed', target, message: NOT_INSTALLED_MESSAGE };
    }

    const open = resolveUrlOpenInvocation(url, deps.platform);
    const openUrl = await spawnDetached(open.exec, open.args, SPAWN_TIMEOUT_MS);
    return openUrl.ok ? { ok: true } : spawnFailure(target, openUrl.reason);
  }

  if (!workspacePath) {
    return {
      ok: false,
      reason: 'invalid-request',
      message: 'workspacePath is required for cursor handoff.',
    };
  }
  if (!isPathWithinDir(workspacePath, deps.contentDir, deps.platform)) {
    return { ok: false, reason: 'path-escape' };
  }
  const resolveCursorBinary = deps.resolveCursorBinary ?? resolveCursorBinaryDefault;
  const cursorBin = await resolveCursorBinary(WHICH_TIMEOUT_MS);
  if (!cursorBin) {
    return {
      ok: false,
      reason: 'not-installed',
      target: 'cursor',
      message: 'Cursor CLI not found on this machine.',
    };
  }
  let invocation: CursorSpawnInvocation;
  try {
    invocation = resolveCursorSpawnInvocation(cursorBin, workspacePath, deps.platform);
  } catch (err) {
    if (!(err instanceof LauncherArgumentError)) throw err;
    log.warn({ err, target }, '[handoff] launch refused');
    return spawnFailure(target, 'spawn-error');
  }
  const spawnBinary = await spawnDetached(invocation.exec, invocation.args, SPAWN_TIMEOUT_MS, {
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  if (!spawnBinary.ok) return spawnFailure(target, spawnBinary.reason);
  await sleep(CURSOR_SETTLE_MS);
  const open = resolveUrlOpenInvocation(url, deps.platform);
  const openUrl = await spawnDetached(open.exec, open.args, SPAWN_TIMEOUT_MS);
  return openUrl.ok ? { ok: true } : spawnFailure(target, openUrl.reason);
}

export function resolveUrlOpenInvocation(
  url: string,
  platform: NodeJS.Platform,
): { exec: string; args: ReadonlyArray<string> } {
  if (platform === 'darwin') return { exec: '/usr/bin/open', args: [url] };
  if (platform === 'win32') {
    return { exec: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  }
  return { exec: 'xdg-open', args: [url] };
}

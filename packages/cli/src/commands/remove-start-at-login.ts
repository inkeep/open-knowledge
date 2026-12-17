import { existsSync, lstatSync, rmSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  ControlError,
  inspectGatewayOwner,
  linuxAutostartPath,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import { loginRegistrationFor } from '../background-host/host/start-at-login.ts';
import {
  START_AT_LOGIN_REQUEST,
  StartAtLoginReplySchema,
} from '../background-host/host/start-at-login-request.ts';
import { PACKAGE_VERSION } from '../constants.ts';
import { controlTarget, START_AT_LOGIN_CALL_TIMEOUT_MS } from './host-control.ts';

export type StartAtLoginRemoval =
  | { readonly kind: 'removed' | 'not-present' }
  | { readonly kind: 'skipped'; readonly detail: string }
  | { readonly kind: 'failed'; readonly cause: string };

export interface RemoveStartAtLoginOptions {
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly channel?: DesktopProductName;
  readonly env?: NodeJS.ProcessEnv;
  readonly cliEntry?: string;
}

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

function manualStartAtLoginLocation(platform: NodeJS.Platform): string {
  return platform === 'darwin'
    ? 'System Settings -> General -> Login Items'
    : 'Settings -> Apps -> Startup';
}

function removeLinuxAutostart(
  home: string,
  channel: DesktopProductName,
  env: NodeJS.ProcessEnv,
): StartAtLoginRemoval {
  const product = DESKTOP_PRODUCTS[channel];
  const file = linuxAutostartPath({
    linuxExecutableName: product.linuxExecutableName,
    env: { ...env, HOME: home },
  });
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'not-present' };
    return {
      kind: 'failed',
      cause: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    if (stat.isSymbolicLink()) unlinkSync(file);
    else if (stat.isFile()) rmSync(file, { force: true });
    else return { kind: 'failed', cause: `expected a file at ${file}` };
    return { kind: 'removed' };
  } catch (error) {
    return {
      kind: 'failed',
      cause: error instanceof Error ? error.message : String(error),
    };
  }
}

async function removeViaRunningHost(
  home: string,
  platform: NodeJS.Platform,
  channel: DesktopProductName,
  env: NodeJS.ProcessEnv,
): Promise<StartAtLoginRemoval> {
  const manual = manualStartAtLoginLocation(platform);
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[channel], home);
  if (!existsSync(paths.discoveryPath)) {
    return {
      kind: 'skipped',
      detail: `could not check Start at login (run uninstall from the installed app, or check ${manual})`,
    };
  }
  let target: ReturnType<typeof controlTarget>;
  try {
    target = controlTarget(home, PACKAGE_VERSION, env);
  } catch {
    return {
      kind: 'skipped',
      detail: `could not reach the background process to check Start at login (check ${manual})`,
    };
  }
  const owner = await inspectGatewayOwner(target.paths, {
    ...target.options,
    lock: gatewayLock,
    reportReadFailure: false,
  });
  if (owner.kind !== 'owner') {
    return {
      kind: 'skipped',
      detail: `could not reach the background process to check Start at login (check ${manual})`,
    };
  }
  try {
    const read = StartAtLoginReplySchema.safeParse(
      await owner.control.request(
        START_AT_LOGIN_REQUEST,
        {},
        { timeoutMs: START_AT_LOGIN_CALL_TIMEOUT_MS },
      ),
    );
    const wasNotRegistered =
      read.success && read.data.kind === 'answer' && read.data.system === 'not_registered';
    if (wasNotRegistered && platform !== 'win32') return { kind: 'not-present' };
    const changed = StartAtLoginReplySchema.safeParse(
      await owner.control.request(
        START_AT_LOGIN_REQUEST,
        { chosen: 'off' },
        { timeoutMs: START_AT_LOGIN_CALL_TIMEOUT_MS },
      ),
    );
    if (!changed.success)
      return { kind: 'failed', cause: 'background process returned an unreadable reply' };
    switch (changed.data.kind) {
      case 'answer':
        if (changed.data.system !== 'not_registered')
          return { kind: 'failed', cause: `Start at login still reports ${changed.data.system}` };
        return { kind: wasNotRegistered ? 'not-present' : 'removed' };
      case 'refused':
      case 'unconfirmed':
        return { kind: 'failed', cause: changed.data.message };
      default: {
        const exhaustive: never = changed.data;
        return { kind: 'failed', cause: `unhandled reply ${JSON.stringify(exhaustive)}` };
      }
    }
  } catch (error) {
    if (error instanceof ControlError && (error.code === 'unsupported' || error.code === 'ending'))
      return {
        kind: 'skipped',
        detail: `the running background process could not check Start at login (check ${manual})`,
      };
    return {
      kind: 'failed',
      cause: error instanceof Error ? error.message : String(error),
    };
  } finally {
    owner.control.close();
  }
}

export async function removeStartAtLoginForRemoval(
  options: RemoveStartAtLoginOptions,
): Promise<StartAtLoginRemoval> {
  const env = options.env ?? process.env;
  const channel = options.channel ?? resolveDesktopProductName();
  if (options.platform === 'linux') return removeLinuxAutostart(options.home, channel, env);

  const registration = loginRegistrationFor({
    cliEntry: options.cliEntry ?? fileURLToPath(import.meta.url),
    env,
    platform: options.platform,
  });
  if (registration === null)
    return removeViaRunningHost(options.home, options.platform, channel, env);

  const controller = new AbortController();
  const current = await registration.read(controller.signal);
  const wasNotRegistered = current === 'not_registered';
  if (wasNotRegistered && options.platform !== 'win32') return { kind: 'not-present' };

  const changed = await registration.change('off', controller.signal);
  switch (changed.outcome) {
    case 'answered':
      if (changed.system !== 'not_registered')
        return { kind: 'failed', cause: `Start at login still reports ${changed.system}` };
      return { kind: wasNotRegistered ? 'not-present' : 'removed' };
    case 'refused':
      return { kind: 'failed', cause: changed.cause };
    case 'unanswered': {
      const reading = await registration.readAgainst('off', controller.signal);
      if (reading.outcome === 'meets')
        return { kind: wasNotRegistered ? 'not-present' : 'removed' };
      return { kind: 'failed', cause: changed.cause };
    }
    default: {
      const exhaustive: never = changed;
      return { kind: 'failed', cause: `unhandled change ${JSON.stringify(exhaustive)}` };
    }
  }
}

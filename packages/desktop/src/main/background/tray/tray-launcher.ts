import {
  type BackgroundHostPaths,
  type LaunchLimitCause,
  readLaunchRequest,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { BACKGROUND_START_TRIES, BACKGROUND_START_TRY_WINDOW_MS } from '../start-tries.ts';
import type { TrayLaunchTrigger } from './host-connector.ts';
import type { MenuLog } from './tray-view.ts';

export interface TrayLauncherDeps {
  readonly paths: BackgroundHostPaths;
  readonly spawnHost: (trigger: TrayLaunchTrigger) => void;
  readonly now: () => number;
  readonly log: MenuLog;
}

export interface TrayLauncher {
  readonly launch: (trigger: TrayLaunchTrigger) => 'launched' | 'refused';
  readonly ended: () => void;
  readonly limitCause: () => LaunchLimitCause;
  readonly reset: () => void;
}

const KEPT_STOPPING_ENDS = 2;

interface Launch {
  readonly at: number;
  endedUnexpectedly: boolean;
}

export function createTrayLauncher(deps: TrayLauncherDeps): TrayLauncher {
  let launches: Launch[] = [];
  return {
    launch: (trigger) => {
      const now = deps.now();
      const pendingUserStart = readLaunchRequest(deps.paths, now)?.trigger === 'user';
      const user = trigger === 'user' || pendingUserStart;
      launches = launches.filter((launch) => now - launch.at < BACKGROUND_START_TRY_WINDOW_MS);
      if (launches.length >= BACKGROUND_START_TRIES) {
        deps.log(
          { trigger, launches: launches.length, windowMs: BACKGROUND_START_TRY_WINDOW_MS },
          'tray host launch refused: launch limit reached; Restart in the tray menu clears the limit',
        );
        return 'refused';
      }
      launches.push({ at: now, endedUnexpectedly: false });
      if (!pendingUserStart) {
        try {
          writeLaunchRequest(
            deps.paths,
            user ? { trigger: 'user', by: 'tray' } : { trigger },
            new Date(now),
          );
        } catch (err) {
          deps.log({ err, trigger }, 'tray could not record the launch request');
        }
      }
      deps.spawnHost(user ? 'user' : trigger);
      return 'launched';
    },
    ended: () => {
      const latest = launches.at(-1);
      if (latest) latest.endedUnexpectedly = true;
    },
    limitCause: () =>
      launches.filter((launch) => launch.endedUnexpectedly).length >= KEPT_STOPPING_ENDS
        ? 'kept-stopping'
        : 'never-started',
    reset: () => {
      launches = [];
    },
  };
}

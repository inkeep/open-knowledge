import type {
  CloudAccountState,
  CloudSignOutOutcome,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { FrontDoorAuth } from './front-door-auth.ts';
import type { CloudAccountDeps } from './ipc.ts';
import { NOTHING_PENDING, type SignOutUploads } from './sign-out-uploads.ts';
import type { CloudRuntime } from './types.ts';

interface LauncherAccountDeps {
  readonly frontDoor: FrontDoorAuth | undefined;
  readonly origin: () => string | null;
  readonly runtime: () => Pick<CloudRuntime, 'signOutOrigin'> | null;
  readonly uploads: Pick<SignOutUploads, 'pending' | 'settle'>;
  readonly isAppWindow: CloudAccountDeps['isAppWindow'];
  readonly logger: DesktopLogger;
}

export function createLauncherAccount(deps: LauncherAccountDeps): CloudAccountDeps {
  const { frontDoor, logger } = deps;
  const origin = (): string | null => (frontDoor === undefined ? null : deps.origin());
  const warn = (event: string) => (err: unknown) => {
    logger.warn({ err: err instanceof Error ? err : new Error(String(err)) }, event);
    return null;
  };
  const state = async (): Promise<CloudAccountState> => {
    const current = origin();
    if (frontDoor === undefined || current === null) return { origin: null };
    const status = await frontDoor.accountStatus(current).catch((err: unknown) => {
      warn('cloud.launcher-account.state-failed')(err);
      return 'unknown' as const;
    });
    return { origin: current, status };
  };
  return {
    isAppWindow: deps.isAppWindow,
    state,
    signOut: async (pending) => {
      const current = origin();
      const runtime = deps.runtime();
      const settled =
        current !== null && runtime !== null
          ? await deps.uploads.settle(current, pending)
          : { uploadsKept: false };
      const outcome: CloudSignOutOutcome =
        current === null
          ? 'complete'
          : runtime === null
            ? 'kept-on-device'
            : await runtime.signOutOrigin(current).catch((err: unknown) => {
                warn('cloud.launcher-account.sign-out-failed')(err);
                throw err;
              });
      return { account: await state(), outcome, ...settled };
    },
    signOutPending: async () => {
      const current = origin();
      return current === null ? NOTHING_PENDING : await deps.uploads.pending(current);
    },
  };
}

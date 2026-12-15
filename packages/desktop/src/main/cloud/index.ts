import type { CloudSignOutOutcome } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DesktopLogger } from '../desktop-logger.ts';
import { describeCloudError } from './errors.ts';
import type { FrontDoorAuth } from './front-door-auth.ts';
import type { CloudRuntime } from './types.ts';

export interface CloudRuntimeDeps {
  readonly logger: Pick<DesktopLogger, 'warn'>;
  readonly signOutAccount: FrontDoorAuth['signOut'];
}

export function createCloudRuntime(deps: CloudRuntimeDeps): CloudRuntime {
  const signOuts = new Map<string, Promise<CloudSignOutOutcome>>();

  async function performSignOut(origin: string): Promise<CloudSignOutOutcome> {
    try {
      return (await deps.signOutAccount(origin)) === 'revoked' ? 'complete' : 'server-unconfirmed';
    } catch (err) {
      deps.logger.warn(
        { origin, code: describeCloudError(err).code },
        'cloud.auth.account-sign-out-failed',
      );
      return 'kept-on-device';
    }
  }

  function signOutOrigin(origin: string): Promise<CloudSignOutOutcome> {
    const running = signOuts.get(origin);
    if (running) return running;
    const done = performSignOut(origin).finally(() => {
      signOuts.delete(origin);
    });
    signOuts.set(origin, done);
    return done;
  }

  return { signOutOrigin };
}

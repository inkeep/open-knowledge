import { lockBaseUrl } from './process-lock.ts';
import { lockAdvertisesUi, readServerLock } from './server-lock.ts';

export function resolveUiInfo({ lockDir }: { lockDir: string }): { baseUrl: string | null } {
  try {
    const serverLock = readServerLock(lockDir);
    if (serverLock && serverLock.draining !== true && lockAdvertisesUi(serverLock)) {
      return { baseUrl: lockBaseUrl(serverLock) };
    }
  } catch (err) {
    process.stderr.write(
      `[ui-info] readServerLock failed at ${lockDir}: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
  return { baseUrl: null };
}

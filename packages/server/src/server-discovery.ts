import { DEFAULT_SERVER_HOST } from '@inkeep/openknowledge-core/brain-discovery';
import { lockAdvertisesUi } from './server-lock.ts';

export { lockBaseUrl } from './process-lock.ts';
export {
  lockServesV1BrainFamilies,
  readServerLock,
} from './server-lock.ts';

export const ATTACH_PROBE_ROUTE = '/collab/__attach_probe__';

export interface ServerReuseInfo {
  url: string;
  kind?: string | undefined;
  pid: number;
  servesUi: boolean;
}

interface ResolveServerReuseDeps {
  readServerLock: () => {
    pid: number;
    port: number;
    url?: string;
    kind?: string;
    draining?: boolean;
    capabilities?: string[];
  } | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  pollIntervalMs: number;
  ownerOpening?: () => boolean;
}

export async function resolveServerReuse(
  deps: ResolveServerReuseDeps,
): Promise<ServerReuseInfo | null> {
  const deadline = deps.now() + deps.timeoutMs;
  let lock = deps.readServerLock();
  while (
    deps.now() < deadline &&
    (lock === null ? deps.ownerOpening?.() === true : lock.draining !== true && lock.port <= 0)
  ) {
    await deps.sleep(deps.pollIntervalMs);
    lock = deps.readServerLock();
  }
  if (lock === null || lock.draining === true || lock.port <= 0) return null;
  if (lockAdvertisesUi(lock) && lock.url !== undefined) {
    return { url: lock.url, kind: lock.kind, pid: lock.pid, servesUi: true };
  }
  return {
    url: lock.url ?? `http://${DEFAULT_SERVER_HOST}:${lock.port}`,
    kind: lock.kind,
    pid: lock.pid,
    servesUi: false,
  };
}
export { findEnclosingBrainRoot } from './fs/find-brain-root.ts';

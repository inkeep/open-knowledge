import type { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  CollaborationLiveness,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import {
  SUBSCRIPTION_QUICK_RETRIES,
  subscriptionRetryDelayMs,
} from '@inkeep/openknowledge-core/collaboration-reconnect';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { getDaemonLogger } from './logger.ts';
import { daemonPublicApi } from './public-api.ts';
import {
  DaemonAuthenticationError,
  type DaemonTransport,
  transportWithSendTimeout,
} from './transport.ts';

const DISCOVERY_TIMEOUT_MS = 5_000;

const probeOnlyUnsynced = new WeakSet<HocuspocusProvider>();

export function createDaemonLiveness(): CollaborationLiveness {
  let timer: ReturnType<typeof setInterval> | undefined;
  return new CollaborationLiveness(
    {
      start(onTick) {
        timer = setInterval(onTick, LIVENESS_TICK_MS);
        timer.unref();
      },
      stop() {
        clearInterval(timer);
        timer = undefined;
      },
    },
    {
      fallbackProbe(provider) {
        if (!provider.isSynced || provider.hasUnsyncedChanges) return;
        provider.forceSync();
        probeOnlyUnsynced.add(provider);
      },
    },
  );
}

export async function discoverDaemonLiveness(
  liveness: CollaborationLiveness,
  serverUrl: string,
  transport?: DaemonTransport,
): Promise<boolean> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    transport?.apiTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
  );
  timeout.unref();
  try {
    const discovery = async () => {
      const { client, projectId: brainId } = daemonPublicApi(
        serverUrl,
        transportWithSendTimeout(transport, DISCOVERY_TIMEOUT_MS),
      );
      const server = await client.brains.server.get({ brainId }, { signal: controller.signal });
      return server?.collaborationKeepAlive === 'ping' ? 'ping' : null;
    };
    const expired = new Promise<undefined>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(undefined), { once: true });
    });
    const mode = await Promise.race([discovery(), expired]);
    if (mode === undefined) return false;
    liveness.setMode(mode);
    return true;
  } catch (error) {
    if (error instanceof DaemonAuthenticationError) throw error;
    const failure = classifyPublicApiError(error);
    if (failure.status === 401 || failure.status === 403) throw new DaemonAuthenticationError();
    if (
      failure.status === 404 ||
      (failure.kind === 'malformed-response' &&
        (failure.status === undefined || failure.status === 200))
    ) {
      liveness.setMode(null);
      return true;
    }
    getDaemonLogger('collaboration-liveness').warn(
      { err: error },
      'Collaboration liveness discovery could not read the server capabilities',
    );
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export interface RejoinBackoff {
  attempts: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function cancelRejoin(backoff: RejoinBackoff): void {
  clearTimeout(backoff.timer);
  backoff.timer = undefined;
}

export function scheduleRejoin(
  provider: HocuspocusProvider,
  backoff: RejoinBackoff,
  stillWanted: () => boolean,
): void {
  if (backoff.timer !== undefined) return;
  if (backoff.attempts === SUBSCRIPTION_QUICK_RETRIES)
    getDaemonLogger('collaboration-liveness').warn(
      { doc: provider.configuration.name },
      'collaboration rejoin still refused; retrying slowly',
    );
  const delay = subscriptionRetryDelayMs(backoff.attempts, Math.random());
  backoff.attempts += 1;
  backoff.timer = setTimeout(() => {
    backoff.timer = undefined;
    if (!provider.isAttached || !stillWanted()) return;
    provider.detach();
    provider.attach();
  }, delay);
  backoff.timer.unref();
}

export function trackDaemonProvider(
  liveness: CollaborationLiveness,
  provider: HocuspocusProvider,
): void {
  liveness.track(provider);
  const socketProvider = provider.configuration.websocketProvider;
  let authenticatedOn: object | null = null;
  const rejoin: RejoinBackoff = { attempts: 0, timer: undefined };
  provider.on('authenticated', () => {
    authenticatedOn = socketProvider.webSocket;
  });
  provider.on('synced', () => {
    cancelRejoin(rejoin);
    rejoin.attempts = 0;
  });
  provider.on('destroy', () => cancelRejoin(rejoin));
  provider.on('authenticationFailed', ({ reason }: { reason: string }) => {
    if (reason !== COLLABORATION_REJECTION.temporarilyUnavailable) return;
    const socket = socketProvider.webSocket;
    if (socket === null || authenticatedOn !== socket) {
      socket?.close();
      return;
    }
    if (!provider.isAttached) return;
    scheduleRejoin(provider, rejoin, () => socketProvider.webSocket === socket);
  });
  provider.on('unsyncedChanges', ({ number }: { number: number }) => {
    if (number !== 1) probeOnlyUnsynced.delete(provider);
  });
  provider.on('close', () => {
    if (probeOnlyUnsynced.delete(provider)) provider.unsyncedChanges = 0;
  });
}

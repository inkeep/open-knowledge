import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { daemonPublicApi } from './public-api.ts';
import {
  DaemonAuthenticationError,
  type DaemonTransport,
  transportWithSendTimeout,
} from './transport.ts';

export type DocumentRecoveryProvider =
  | { readonly kind: 'supported' }
  | { readonly kind: 'unknown'; readonly reason: 'unavailable' };

const DISCOVERY_TIMEOUT_MS = 5_000;

export async function discoverDocumentRecoveryProvider(
  serverUrl: string,
  transport?: DaemonTransport,
): Promise<DocumentRecoveryProvider> {
  const { client, projectId: brainId } = daemonPublicApi(
    serverUrl,
    transportWithSendTimeout(transport, DISCOVERY_TIMEOUT_MS),
  );
  try {
    await client.brains.server.get(
      { brainId },
      { signal: AbortSignal.timeout(transport?.apiTimeoutMs ?? DISCOVERY_TIMEOUT_MS) },
    );
    return { kind: 'supported' };
  } catch (error) {
    if (error instanceof DaemonAuthenticationError) throw error;
    const { status } = classifyPublicApiError(error);
    if (status === 401 || status === 403) throw new DaemonAuthenticationError();
    return { kind: 'unknown', reason: 'unavailable' };
  }
}

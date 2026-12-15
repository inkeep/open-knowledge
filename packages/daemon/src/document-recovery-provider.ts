import { ServerInfoSuccessSchema } from '@inkeep/openknowledge-core';
import { DaemonAuthenticationError, type DaemonTransport } from './transport.ts';

export type DocumentRecoveryProvider =
  | { readonly kind: 'supported' }
  | {
      readonly kind: 'unknown';
      readonly reason: 'missing' | 'invalid' | 'unavailable' | 'identity-not-owned';
    };

const DISCOVERY_TIMEOUT_MS = 5_000;

export async function discoverDocumentRecoveryProvider(
  serverUrl: string,
  transport?: DaemonTransport,
): Promise<DocumentRecoveryProvider> {
  try {
    const response = await (transport?.fetch ?? fetch)(
      `${serverUrl.replace(/\/$/, '')}/api/server-info`,
      { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS), redirect: 'error' },
    );
    if (response.status === 401 || response.status === 403) throw new DaemonAuthenticationError();
    if (!response.ok) {
      await response.body?.cancel();
      return { kind: 'unknown', reason: 'unavailable' };
    }
    const parsed = ServerInfoSuccessSchema.safeParse(await response.json());
    if (!parsed.success) return { kind: 'unknown', reason: 'invalid' };
    switch (parsed.data.storeOwnsDocIdentity) {
      case true:
        return { kind: 'supported' };
      case false:
        return { kind: 'unknown', reason: 'identity-not-owned' };
      case undefined:
        return { kind: 'unknown', reason: 'missing' };
    }
  } catch (error) {
    if (error instanceof DaemonAuthenticationError) throw error;
    return { kind: 'unknown', reason: 'unavailable' };
  }
}

import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { publicApiFetch } from '@/lib/public-api-client';
import type { SettingsWriteClients, SettingsWriteHost } from './settings-write';

function sameOriginClients(keepalive: boolean): SettingsWriteClients {
  const send = (scope: 'account' | 'project') => {
    const fetch = publicApiFetch(scope, 'no-store');
    return keepalive
      ? (url: URL | string, init: RequestInit) => fetch(url, { ...init, keepalive: true })
      : fetch;
  };
  return {
    accountApi: createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'full',
      origin: window.location.origin,
      credentials: 'same-origin',
      fetch: send('account'),
    }),
    brainApi: ({ accountId, brainId }) =>
      createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation: 'full',
        origin: window.location.origin,
        basePath: canonicalCloudBrainPath(brainId),
        credentials: 'same-origin',
        headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: accountId },
        fetch: send('project'),
      }),
  };
}

export function createSameOriginSettingsWriteHost(): SettingsWriteHost {
  return {
    ...sameOriginClients(false),
    closingPage: sameOriginClients(true),
  };
}

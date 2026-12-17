import { brainIdOnWire } from '@inkeep/openknowledge-core/names';
import {
  type BrainCapabilityList,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import type { BrainSettingsPlace, ConnectBrain } from './settings-root';

function cloudBrainConnection(brain: CloudBrainRef): ConnectBrain {
  return async (_identity, closingPage) => {
    const { transport } = configuredClients().cloudBrain(brain);
    return {
      api: createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation: 'except-outputs',
        ...transport,
        fetch: (url, init) =>
          transport.fetch(url, {
            ...init,
            cache: 'no-store',
            ...(closingPage ? { keepalive: true } : {}),
          }),
      }),
      brainId: brainIdOnWire(brain),
    };
  };
}

export function cloudBrainSettingsPlace(
  brain: CloudBrainRef,
  capabilities?: BrainCapabilityList,
): BrainSettingsPlace {
  return {
    brain: { host: 'cloud', server: brain.account.server, brainId: brain.brainId },
    accountId: brain.account.accountId,
    connect: cloudBrainConnection(brain),
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}

import { brainIdOnWire } from '@inkeep/openknowledge-core/names';
import {
  brainUploadsUrl,
  createUploadClient,
  type UploadFetch,
} from '@inkeep/openknowledge-core/uploads';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import type { CloudBrainRef } from './data/clients/clients';
import { configuredClients } from './data/clients/installed-clients';

export interface UploadDestination {
  readonly uploadsUrl: string;
  readonly fetch: UploadFetch;
}

export function cloudBrainUploadDestination(brain: CloudBrainRef): UploadDestination {
  const { transport } = configuredClients().cloudBrain(brain);
  const brainId = brainIdOnWire(brain);
  return {
    uploadsUrl: brainUploadsUrl(`${transport.origin}${transport.basePath ?? ''}`, brainId),
    fetch: (url, init) => transport.fetch(url, init),
  };
}

export function uploadClientTo(destination: () => UploadDestination) {
  return createUploadClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    fetch: (input, init) => destination().fetch(input, init),
    uploadsUrl: () => destination().uploadsUrl,
  });
}

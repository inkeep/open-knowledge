import { createUploadClient, type UploadFetch } from '@inkeep/openknowledge-core/uploads';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';

export interface UploadDestination {
  readonly uploadsUrl: string;
  readonly fetch: UploadFetch;
}

export function uploadClientTo(destination: () => UploadDestination) {
  return createUploadClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    fetch: (input, init) => destination().fetch(input, init),
    uploadsUrl: () => destination().uploadsUrl,
  });
}

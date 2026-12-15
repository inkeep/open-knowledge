import type { BrainServer, BrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import { publicApiBrainId } from './brain-capabilities';
import { connectBrainPublicApi } from './public-api-client';

async function connectShownBrainServer(observe?: (response: Response) => void) {
  const brainId = publicApiBrainId();
  const api = await connectBrainPublicApi({
    validation: 'full',
    cache: 'no-store',
    ...(observe === undefined ? {} : { observe }),
  });
  if (brainId === null || api === undefined) throw new Error('This page shows no brain.');
  return { brainId, server: api.brains.server };
}

export async function readShownBrainServer(
  signal?: AbortSignal,
  observe?: (response: Response) => void,
): Promise<BrainServer> {
  const { brainId, server } = await connectShownBrainServer(observe);
  return server.get({ brainId }, { signal });
}

export async function readShownBrainServerStatus(signal?: AbortSignal): Promise<BrainServerStatus> {
  const { brainId, server } = await connectShownBrainServer();
  return server.status.get({ brainId }, { signal });
}

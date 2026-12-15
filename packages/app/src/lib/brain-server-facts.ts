import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { publicApiBrainId } from './brain-capabilities';
import { connectBrainPublicApi } from './public-api-client';

export async function readShownBrainServer(
  signal?: AbortSignal,
  observe?: (response: Response) => void,
): Promise<BrainServer> {
  const brainId = publicApiBrainId();
  const api = await connectBrainPublicApi({
    validation: 'full',
    cache: 'no-store',
    ...(observe === undefined ? {} : { observe }),
  });
  if (brainId === null || api === undefined) throw new Error('This page shows no brain.');
  return api.brains.server.get({ brainId }, { signal });
}

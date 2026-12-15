import { type BrainServer, createPublicApiClient } from '@inkeep/openknowledge-core/public-api';

export function readBrainServer(
  origin: string,
  { brainId = 'local', signal }: { readonly brainId?: string; readonly signal?: AbortSignal } = {},
): Promise<BrainServer> {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin,
    validation: 'full',
  }).brains.server.get({ brainId }, { signal });
}

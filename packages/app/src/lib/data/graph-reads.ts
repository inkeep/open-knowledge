import { queryOptions } from '@tanstack/react-query';
import { readLinkGraph } from '@/lib/link-graph-client';
import { type BrainReadScope, brainReadKey } from './brain-read-scope';
import { channelReadPolicy } from './query-client';

export function fullGraphReadOptions(scope: BrainReadScope & { readonly directoryScope: string }) {
  return queryOptions({
    ...channelReadPolicy(['graph', 'files'], { diagnostic: 'fullscreen-graph-skills' }),
    queryKey: brainReadKey(scope, ['brains', 'links', 'graph', 'get'], {
      brainId: scope.brainId,
      directoryScope: scope.directoryScope,
    }),
    queryFn: ({ signal }) => readLinkGraph(null, signal),
  });
}

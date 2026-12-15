import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type { ResourceParam } from './resource';
import { ResourceError } from './resource-error';
import type { V1Source } from './sources';

const LIST_CHANGED_REREADS = 2;

function statusOf(error: unknown): number | null {
  return error instanceof ResourceError
    ? error.status
    : (classifyPublicApiError(error).status ?? null);
}

export async function rereadWhenListChanged<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let rereads = 0; ; rereads += 1) {
    try {
      return await read();
    } catch (error) {
      if (statusOf(error) !== 412 || rereads >= LIST_CHANGED_REREADS || signal?.aborted)
        throw error;
    }
  }
}

export function rereadingWhenListChanged<T, P extends readonly ResourceParam[]>(
  source: V1Source<T, P>,
): V1Source<T, P> {
  return {
    ...source,
    load: (context, ...params) =>
      rereadWhenListChanged(() => source.load(context, ...params), context.signal),
  };
}

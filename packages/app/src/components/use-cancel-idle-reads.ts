import { hashKey } from '@tanstack/react-query';
import { useEffect } from 'react';
import { queryClient } from '@/lib/data/query-client';

export function useCancelIdleReads(
  queryKeys: readonly (readonly unknown[])[],
  idle: boolean,
): void {
  const hashes = queryKeys.map((queryKey) => hashKey(queryKey)).join('\n');
  useEffect(() => {
    if (!idle) return;
    const idleHashes = new Set(hashes.split('\n'));
    void queryClient.cancelQueries({ predicate: (read) => idleHashes.has(read.queryHash) });
  }, [idle, hashes]);
}

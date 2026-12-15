import { hashKey, type Query, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { resumePendingBrainFollowers } from '@/components/launcher/pending-brain-follower';
import { settingsKeys } from '@/lib/data/settings-keys';
import { useAccountSessionEnded } from '@/lib/page-account';
import { accountApiOf, useSignedInAccount } from './shell-data';

function listedWorkspaceOf(accountId: string, query: Query): string | undefined {
  const options: unknown = query.queryKey[2];
  if (typeof options !== 'object' || options === null || !('input' in options)) return undefined;
  const { input } = options;
  if (typeof input !== 'object' || input === null || !('workspaceId' in input)) return undefined;
  const { workspaceId } = input;
  if (typeof workspaceId !== 'string') return undefined;
  return hashKey(settingsKeys(accountId).brains(workspaceId)) === query.queryHash
    ? workspaceId
    : undefined;
}

export function PendingBrainFollowers() {
  const accountId = useSignedInAccount().data?.userId;
  const ended = useAccountSessionEnded();
  const queryClient = useQueryClient();
  useEffect(() => {
    if (accountId === undefined || ended) return;
    const followers = resumePendingBrainFollowers(accountApiOf(accountId), accountId);
    const answeredLists = new Set<string>();
    const stopWatching = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual)
        return;
      const workspaceId = listedWorkspaceOf(accountId, event.query);
      if (workspaceId === undefined) return;
      const firstInThisTab = !answeredLists.has(workspaceId);
      answeredLists.add(workspaceId);
      followers.recheck(workspaceId, { firstInThisTab });
    });
    return () => {
      stopWatching();
      followers.stop();
    };
  }, [accountId, ended, queryClient]);
  return null;
}

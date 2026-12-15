import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, useQueryClient } from '@tanstack/react-query';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { queryFailureAt } from '@/lib/data/query-client';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

export function workspaceListGuidance(error: unknown): string | undefined {
  return isDesktopPage() && classifyPublicApiError(error).source === 'response'
    ? unreadableAnswerGuidance()
    : undefined;
}

export function useWorkspaceListGuidance(
  queryKey: QueryKey,
  read: { readonly error: unknown; readonly errorUpdatedAt: number },
): string | undefined {
  const client = useQueryClient();
  return workspaceListGuidance(read.error ?? queryFailureAt(client, queryKey, read.errorUpdatedAt));
}

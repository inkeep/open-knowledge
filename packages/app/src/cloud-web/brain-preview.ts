import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  classifyPublicApiError,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { queryOptions, experimental_streamedQuery as streamedQuery } from '@tanstack/react-query';
import { type PreviewBlock, previewBlocks } from '@/components/home/preview-blocks';
import { savedActiveTab } from '@/editor/editor-tabs';
import { isUnauthorized } from '@/lib/cloud-brain-catalog';
import { accountQueryPrefix } from '@/lib/data/query-client';
import { PENDING_MENTION_NAME } from '@/lib/data/resources/mention-people';
import { readEveryoneWithBrainAccess } from '@/lib/data/settings-reads';
import { isPagePath } from '@/lib/listed-entry';
import { cloudAccountRef, cloudBrainStorageScope } from '@/lib/storage-scope';
import { accountApiOf } from './shell-data';

const README = storedDocumentPath('README.md');
const BRAIN_PREVIEW_STALE_MS = 5 * 60_000;

export function lastOpenDocumentPath(brainId: string, accountId: string): DocumentPath | null {
  const tab = savedActiveTab(cloudBrainStorageScope(cloudAccountRef(accountId), brainId));
  if (tab === null || tab.text) return null;
  return tab.path;
}

function isMissingDocument(error: unknown): boolean {
  return publicApiNotFoundResource(error) === 'document';
}

function isUnservedDocument(error: unknown): boolean {
  const { source, code } = classifyPublicApiError(error);
  return (
    isMissingDocument(error) ||
    (source === 'api' && (code === 'BAD_REQUEST' || code === 'PAYLOAD_TOO_LARGE'))
  );
}

export function brainPreviewQuery({
  accountId,
  brainId,
  lastPath,
}: {
  accountId: string;
  brainId: string;
  lastPath: DocumentPath | null;
}) {
  const unknownName = t`Unknown user`;
  return queryOptions({
    queryKey: [accountQueryPrefix(accountId), 'project-preview', brainId, lastPath, unknownName],
    staleTime: BRAIN_PREVIEW_STALE_MS,
    networkMode: 'offlineFirst',
    retry: false,
    queryFn: streamedQuery<PreviewBlock[], PreviewBlock[]>({
      initialValue: [],
      reducer: (_previous, blocks) => blocks,
      refetchMode: 'replace',
      streamFn: async function* ({ signal }) {
        const api = accountApiOf(accountId);
        const pageContent = async (
          path: DocumentPath,
          noPage: (error: unknown) => boolean,
        ): Promise<string | null> => {
          try {
            const doc = await api.brains.documents.content.lookup({ brainId, path }, { signal });
            return isPagePath(doc.document.path) ? doc.content : null;
          } catch (error) {
            if (noPage(error)) return null;
            throw error;
          }
        };
        try {
          const content =
            (lastPath === null || lastPath === README
              ? null
              : await pageContent(lastPath, isUnservedDocument)) ??
            (await pageContent(README, isMissingDocument));
          if (content === null) {
            yield [];
            return;
          }
          let hasMentions = false;
          yield previewBlocks(content, 14, () => {
            hasMentions = true;
            return PENDING_MENTION_NAME;
          });
          if (!hasMentions) return;

          const names = new Map<string, string>();
          try {
            const { items } = await readEveryoneWithBrainAccess(
              { accountApi: api },
              brainId,
              signal,
            );
            for (const { user } of items) names.set(user.userId, user.name);
            const mentioned = new Set<string>();
            previewBlocks(content, 14, (userId) => {
              mentioned.add(userId);
              return '';
            });
            const unnamed = [...mentioned].filter((userId) => !names.has(userId));
            if (unnamed.length > 0) {
              const brain = await api.brains.get({ brainId }, { signal });
              if (brain.kind === 'cloud')
                await Promise.all(
                  unnamed.map(async (userId) => {
                    try {
                      const member = await api.workspaces.members.get(
                        { workspaceId: brain.workspaceId, userId },
                        { signal },
                      );
                      names.set(userId, member.user.name);
                    } catch (error) {
                      const { source, code } = classifyPublicApiError(error);
                      if (signal.aborted || source !== 'api' || code !== 'NOT_FOUND') throw error;
                    }
                  }),
                );
            }
          } catch (error) {
            if (signal.aborted) throw error;
            const { source, code } = classifyPublicApiError(error);
            if (source !== 'api' || (code !== 'FORBIDDEN' && code !== 'UNAUTHORIZED')) {
              yield previewBlocks(content, 14, () => unknownName);
              throw error;
            }
          }
          yield previewBlocks(content, 14, (userId) => names.get(userId) ?? unknownName);
        } catch (error) {
          if (!isUnauthorized(error) && !signal.aborted)
            console.warn('[cloud-home] project preview failed', { projectId: brainId, error });
          throw error;
        }
      },
    }),
  });
}

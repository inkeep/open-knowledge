import { commentPath } from '@inkeep/openknowledge-core/comments-api';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { t } from '@lingui/core/macro';
import { currentRoute } from '@/lib/app-route';
import {
  commentMessageIdFromHash,
  hashFromDocPath,
  hashFromFolderPath,
  isSameHash,
  replaceHashWithoutNavigation,
  threadIdFromHash,
} from '@/lib/doc-hash';
import { toast } from '@/lib/toast';
import { revealComment } from './reveal-comment';
import { cancelThreadCardFocus, requestThreadCardFocus } from './thread-bus';
import { type CommentsFailure, readCommentThread } from './v1-client';

type ThreadLinkTarget =
  | { readonly kind: 'thread'; readonly documentPath: string; readonly path: DocumentPath }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unreachable' };

const GONE_REASONS: ReadonlySet<CommentsFailure['reason']> = new Set([
  'not-found',
  'forbidden',
  'invalid-request',
]);

let opening: string | null = null;

async function findThreadLinkTarget(threadId: string): Promise<ThreadLinkTarget> {
  const read = await readCommentThread(threadId);
  if (read.ok) {
    const documentPath = commentPath(read.value);
    return documentPath === null || read.value.path === null
      ? { kind: 'gone' }
      : { kind: 'thread', documentPath, path: DocumentPathSchema.parse(read.value.path) };
  }
  return GONE_REASONS.has(read.reason) ? { kind: 'gone' } : { kind: 'unreachable' };
}

export function openThreadLink(
  link: string,
  returnHash: string | null,
  rewriteRoute: (route: string) => void,
): void {
  const threadId = threadIdFromHash(link);
  if (threadId === null || opening === link) return;
  opening = link;
  void findThreadLinkTarget(threadId).then((target) => {
    if (opening === link) opening = null;
    if (!isSameHash(currentRoute(), link)) return;
    if (target.kind === 'thread') {
      rewriteRoute(hashFromDocPath(target.path));
      requestThreadCardFocus(threadId, commentMessageIdFromHash(link));
      revealComment({
        documentPath: target.documentPath,
        path: target.path,
        quote: '',
        threadId,
        onGiveUp: () => cancelThreadCardFocus(threadId),
      });
      return;
    }
    if (returnHash === null) rewriteRoute(hashFromFolderPath(''));
    else replaceHashWithoutNavigation(returnHash, 'permanent');
    toast.show({
      title:
        target.kind === 'gone'
          ? t`That comment is no longer available.`
          : t`That comment couldn't be opened. Check your connection and try again.`,
      tone: 'error',
    });
  });
}

import { useEffect, useState } from 'react';
import {
  type CommentAwaitingDocument,
  listCommentsAwaitingDocument,
  openCommentDraftSession,
  subscribeCommentDraftChanges,
} from './comment-draft-repository';
import { useCommentDraftScope } from './use-comment-draft';

export type { CommentAwaitingDocument } from './comment-draft-repository';

export function useCommentsAwaitingDocument(): readonly CommentAwaitingDocument[] {
  const scope = useCommentDraftScope();
  const key = JSON.stringify(scope);
  const [shown, setShown] = useState<{
    readonly key: string;
    readonly comments: readonly CommentAwaitingDocument[];
  }>({ key: '', comments: [] });
  useEffect(() => {
    if (scope === null) return;
    let active = true;
    let reads = 0;
    const read = (): void => {
      reads += 1;
      const mine = reads;
      void openCommentDraftSession(scope)
        .then(listCommentsAwaitingDocument)
        .then((comments) => {
          if (!active || mine !== reads) return;
          setShown((previous) =>
            previous.key === key && JSON.stringify(previous.comments) === JSON.stringify(comments)
              ? previous
              : { key, comments },
          );
        })
        .catch((error: unknown) => {
          console.warn(
            '[comments] the Comments tab could not read comments waiting for their page',
            { brainKey: scope.brainKey },
            error,
          );
        });
    };
    read();
    const stop = subscribeCommentDraftChanges((event) => {
      if (event.backendId !== scope.backendId || event.principalId !== scope.principalId) return;
      if (event.kind === 'changed' && event.brainKey !== scope.brainKey) return;
      read();
    });
    return () => {
      active = false;
      stop();
    };
  }, [key, scope]);
  return shown.key === key ? shown.comments : [];
}

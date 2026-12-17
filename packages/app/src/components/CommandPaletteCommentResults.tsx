import { type CommentThread, commentDocName } from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquare } from 'lucide-react';
import type { ReactNode } from 'react';
import { commentAuthorLabel, writtenByViewer } from '@/comments/comment-author-label';
import { type CommentSearchHit, searchCommentThreads } from '@/comments/comment-find';
import { useCommentThreads } from '@/comments/v1-store';
import { HighlightedText } from '@/components/CommandPaletteHighlightedText';
import { UserText } from '@/components/UserText';
import { CommandEmpty, CommandGroup, CommandItem } from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';

const MAX_COMMENT_ROWS = 50;
const SNIPPET_LEAD = 32;

function snippetOf({ text, matchStart }: CommentSearchHit): string {
  const from = Math.max(0, matchStart - SNIPPET_LEAD);
  return `${from > 0 ? '…' : ''}${text.slice(from).replace(/\s+/g, ' ')}`;
}

export function CommandPaletteCommentResults({
  query,
  unavailable,
  inactive = false,
  onOpenThread,
}: {
  query: string;
  unavailable: boolean;
  inactive?: boolean;
  onOpenThread: (thread: CommentThread) => void;
}) {
  const { t } = useLingui();
  const snapshot = useCommentThreads(null);
  const principalId = useOptionalDocumentContext()?.principal?.id ?? null;
  const hits = searchCommentThreads(snapshot.threads, query, MAX_COMMENT_ROWS);
  const loaded = snapshot.status === 'ready' || snapshot.status === 'cached';

  let status: ReactNode = null;
  if (!unavailable && hits.length === 0) {
    if (loaded) {
      status = query ? t`No comments match "${query}".` : t`No comments yet.`;
    } else if (snapshot.status === 'error') {
      status = (
        <Trans>
          Failed to load comments. Press <Kbd aria-label={t`Escape`}>Esc</Kbd> and re-open to retry.
        </Trans>
      );
    } else {
      status = <Trans>Loading comments</Trans>;
    }
  }

  return (
    <CommandGroup heading={query ? t`Comments matching "${query}"` : t`Recent comments`}>
      {status === null ? null : <CommandEmpty>{status}</CommandEmpty>}
      {hits.map((hit) => {
        const { thread, message } = hit;
        const docName = commentDocName(thread) ?? '';
        const author = writtenByViewer(message, principalId)
          ? t`You`
          : (commentAuthorLabel(message) ?? '');
        return (
          <CommandItem
            key={`comment:${thread.id}`}
            value={`comment ${thread.id}`}
            disabled={inactive}
            onSelect={() => onOpenThread(thread)}
            data-testid={`command-palette-comment-${thread.id}`}
            className="items-start"
          >
            <MessageSquare className="mt-0.5" />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <UserText className="truncate">
                <HighlightedText text={snippetOf(hit)} query={query} />
              </UserText>
              <span className="flex min-w-0 gap-1.5 text-muted-foreground text-xs">
                {author === '' ? null : (
                  <UserText className="max-w-1/2 truncate">{author}</UserText>
                )}
                <UserText className="truncate">{docName}</UserText>
                {thread.status === 'resolved' ? (
                  <span className="shrink-0">
                    <Trans>Resolved</Trans>
                  </span>
                ) : null}
              </span>
            </div>
          </CommandItem>
        );
      })}
    </CommandGroup>
  );
}

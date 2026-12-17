import {
  passageNoteText,
  THREAD_DOCUMENT_PATH,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { passageNoteParts } from '@inkeep/openknowledge-core/comments-api';
import { markdownToPlainText } from '@inkeep/openknowledge-core/markdown/plain-text';
import { useLingui } from '@lingui/react/macro';
import { FileText, X } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { COMMENT_FILE_CHIP_CLASS, COMMENT_PERSON_CHIP_CLASS } from '@/comments/comment-rich-text';
import { Button } from '@/components/ui/base-button';
import { revealPassage } from '@/editor/reveal-passage';
import { useMentionName } from '@/hooks/use-mention-name';
import type { PassageAttachment } from '@/lib/acp/passage-attachment';
import { pageTitleOf } from '@/lib/listed-entry';
import { cn } from '@/lib/utils';

type PassageCardProps = {
  readonly passage: PassageAttachment;
  readonly testId: string;
} & (
  | { readonly placement: 'composer'; readonly onRemove: () => void }
  | { readonly placement: 'message' }
);

function NoteWithMentions({ passage }: { readonly passage: PassageAttachment }): ReactNode {
  const { t } = useLingui();
  const note = passageNoteText(passage.note);
  if (note === undefined) return null;
  const children: ReactNode[] = [];
  let offset = 0;
  for (const part of passageNoteParts(note, passage.noteMentions)) {
    if (part.kind === 'text') {
      children.push(part.text);
      offset += part.text.length;
      continue;
    }
    if (part.kind === 'person') {
      const name = part.displayName ?? t`Unknown user`;
      children.push(
        <span
          key={`person-${offset}`}
          data-user-mention=""
          data-user-id={part.userId}
          className={COMMENT_PERSON_CHIP_CLASS}
        >
          {name}
        </span>,
      );
      offset += name.length;
      continue;
    }
    children.push(
      <span
        key={`file-${offset}`}
        data-file-mention={part.path}
        className={COMMENT_FILE_CHIP_CLASS}
      >
        {part.label}
      </span>,
    );
    offset += part.label.length;
  }
  return children;
}

export function PassageCard(props: PassageCardProps): ReactNode {
  const { passage, testId, placement } = props;
  const { t } = useLingui();
  const quoteId = useId();
  const noteId = useId();
  const documentPath = passage.source[THREAD_DOCUMENT_PATH];
  const { selection } = passage.source;
  const docLabel = pageTitleOf(documentPath);
  const note = passageNoteText(passage.note);
  const plainPreview = markdownToPlainText(passage.data);
  const hasMentions = markdownToPlainText(passage.data, () => '') !== plainPreview;
  const mentionName = useMentionName(hasMentions);
  const preview = markdownToPlainText(passage.data, mentionName);
  return (
    <div className="group relative inline-flex w-56 max-w-full" data-testid={testId}>
      <Button
        type="button"
        variant="ghost"
        onClick={() => revealPassage({ documentPath, selection, text: passage.data })}
        aria-label={t`Go to the passage in ${docLabel}`}
        aria-describedby={note === undefined ? quoteId : `${quoteId} ${noteId}`}
        title={documentPath}
        className={cn(
          'h-auto min-h-14 w-full flex-col items-start justify-start gap-1 overflow-hidden rounded-md border border-input px-2 py-1.5 text-start font-normal hover:bg-accent',
          placement === 'composer' ? 'bg-muted' : 'bg-background',
        )}
        data-testid={`${testId}-open`}
      >
        <span className="flex w-full min-w-0 items-center gap-1 font-medium text-foreground text-xs">
          <FileText className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{docLabel}</span>
        </span>
        <span
          id={quoteId}
          className="line-clamp-2 w-full whitespace-normal border-border border-s-2 ps-1.5 text-muted-foreground text-xs"
        >
          {preview.replace(/\s+/g, ' ').trim()}
        </span>
        {note === undefined ? null : (
          <span
            id={noteId}
            className="line-clamp-3 w-full wrap-break-word whitespace-pre-line text-foreground text-xs"
          >
            <NoteWithMentions passage={passage} />
          </span>
        )}
      </Button>
      {placement === 'composer' ? (
        <Button
          type="button"
          size="icon"
          variant="secondary"
          onClick={(event) => {
            event.stopPropagation();
            props.onRemove();
          }}
          aria-label={t`Remove the passage from ${docLabel}`}
          className="absolute top-0.5 end-0.5 size-5 rounded-full border border-border bg-background/80 p-0 shadow-sm opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          data-testid={`${testId}-remove`}
        >
          <X className="size-3" aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}

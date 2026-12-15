import {
  type CommentMessage,
  type CommentThread,
  commentDocName,
} from '@inkeep/openknowledge-core/comments-api';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { Globe2, LockKeyhole } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import { useOptionalPageList } from '@/components/PageListContext';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipTrigger } from '@/components/ui/base-tooltip';
import { InternalDocPreviewTooltipContent } from '@/editor/link-preview/InternalDocPreviewCard';
import { useInternalDocPreview } from '@/editor/link-preview/use-internal-doc-preview';
import { useMentionNames } from '@/hooks/use-mention-name';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { routeHref } from '@/lib/app-route';
import { hashFromDocPath, hashIfListed } from '@/lib/doc-hash';
import { cn } from '@/lib/utils';
import { CommentMarkdown } from './CommentMarkdown';
import { commentAudience } from './comment-audience';
import {
  COMMENT_AGENT_CHIP_CLASS,
  COMMENT_FILE_CHIP_CLASS,
  COMMENT_PERSON_CHIP_CLASS,
  type CommentRichDraft,
  commentFilePath,
  contentFromCommentDraft,
} from './comment-rich-text';
import { formatCommentTimestamp } from './comment-timestamp';

export const UNDO_WINDOW_MS = 10_000;

export const COMMENT_MESSAGE_ITEM_CLASS = 'group/comment-message flex min-w-0 flex-col gap-1';

export const COMMENT_OWN_BUBBLE_CLASS =
  'min-w-0 max-w-[85%] self-end rounded-2xl rounded-ee-xs bg-muted px-3 py-1.5 has-[pre]:w-full';

export function CommentAuthorAvatar({
  actor,
  seed,
  name,
}: {
  actor: CommentMessage['actor'];
  seed: string;
  name: string;
}) {
  if (actor !== null) {
    return (
      <span
        aria-hidden="true"
        className="flex size-5.5 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
      >
        <NamedAgentIcon agentName={actor.name} width={14} height={14} />
      </span>
    );
  }
  return (
    <span aria-hidden="true" className="flex shrink-0">
      <PersonAvatar seed={seed} name={name} image={null} />
    </span>
  );
}

export function CommentMessageHeader({
  metaId,
  author,
  avatar,
  own = false,
  at,
  marks,
  control,
  reservesControl = false,
}: {
  metaId?: string;
  author: ReactNode;
  avatar?: ReactNode;
  own?: boolean;
  at: string | number | undefined;
  marks?: ReactNode;
  control?: ReactNode;
  reservesControl?: boolean;
}) {
  const { i18n } = useLingui();
  const now = useActivityClock();
  const time = at !== undefined && (
    <time dateTime={typeof at === 'number' ? new Date(at).toISOString() : at}>
      {formatCommentTimestamp(at, i18n.locale, now)}
    </time>
  );
  if (own) {
    return (
      <div
        className={cn(
          'flex items-center justify-end gap-1 text-muted-foreground',
          reservesControl && 'min-h-6',
        )}
      >
        {control ? (
          <div className="opacity-0 transition-opacity focus-within:opacity-100 group-hover/comment-message:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none">
            {control}
          </div>
        ) : null}
        <div id={metaId} className="relative min-w-0 text-xs">
          <span className="sr-only">{author}</span> {time}
          {marks}
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-6 items-start justify-between gap-2">
      <div className="flex min-w-0 items-start gap-2">
        {avatar ? <span className="flex h-6 shrink-0 items-center">{avatar}</span> : null}
        <div
          id={metaId}
          className="min-w-0 wrap-anywhere py-0.75 text-xs leading-4.5 text-muted-foreground [&>time]:inline-block [&>time]:max-w-full"
        >
          <span className="font-medium text-1sm text-foreground">{author}</span> {time}
          {marks}
        </div>
      </div>
      {control}
    </div>
  );
}

export function CommentVisibilityBadge({
  visibility,
}: {
  visibility: CommentThread['visibility'];
}) {
  if (!commentAudience().canChoose || (visibility !== 'shared' && visibility !== 'private'))
    return null;
  return (
    <Badge variant="secondary" className="h-6 gap-1.5 px-2 text-[11px]">
      {visibility === 'shared' ? (
        <Globe2 aria-hidden="true" className="size-3 text-info" />
      ) : (
        <LockKeyhole aria-hidden="true" className="size-3 text-muted-foreground" />
      )}
      <span>{visibility === 'shared' ? <Trans>Everyone</Trans> : <Trans>Only Me</Trans>}</span>
    </Badge>
  );
}

export function CommentAnchorQuote({ text }: { text: string }) {
  return (
    <div className="w-full border-info/50 border-s-2 px-2.5 py-0.5 text-1sm text-muted-foreground">
      <span className="line-clamp-2">“{text}”</span>
    </div>
  );
}

export function CommentMessageMark({ children }: { children: ReactNode }) {
  return (
    <>
      {' '}
      <span>{children}</span>
    </>
  );
}

interface FileLinkProps {
  docName: string;
  hash: string;
  anchor: string | null;
  label: string;
}

function fileAnchor({ hash, label }: FileLinkProps) {
  return (
    <a
      href={routeHref(hash)}
      className={`${COMMENT_FILE_CHIP_CLASS} hover:decoration-2`}
      onClick={(event) => event.stopPropagation()}
    >
      {label}
    </a>
  );
}

function CommentFileLink(props: FileLinkProps) {
  const [open, setOpen] = useState(false);
  const preview = useInternalDocPreview({
    docName: props.docName,
    anchor: props.anchor,
    enabled: open,
  });
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger render={fileAnchor(props)} />
      {preview ? <InternalDocPreviewTooltipContent preview={preview} /> : null}
    </Tooltip>
  );
}

function PersonMention({
  userId,
  label,
  person,
  lookUp,
  pending,
}: {
  userId: string;
  label: string;
  person: NonNullable<CommentMessage['resolvedMentions']>[number] | undefined;
  lookUp: boolean;
  pending: boolean;
}) {
  const people = useMentionNames(lookUp);
  const deactivated = people.deactivated(userId);
  const shownActive = person === undefined ? pending : person.name !== '';
  return (
    <span
      data-user-id={userId}
      data-user-mention=""
      data-deactivated={deactivated}
      className={
        shownActive && !deactivated
          ? COMMENT_PERSON_CHIP_CLASS
          : 'rounded bg-muted px-0.5 font-medium text-muted-foreground'
      }
    >
      {label}
      {deactivated ? (
        <>
          {' '}
          <span className="text-xs font-normal">
            <Trans>Deactivated</Trans>
          </span>
        </>
      ) : null}
    </span>
  );
}

export function CommentMessageText({
  draft,
  resolvedMentions,
  resolvedDocuments,
  pending,
  active,
  id,
}: {
  draft: CommentRichDraft;
  resolvedMentions: CommentMessage['resolvedMentions'] | undefined;
  resolvedDocuments: CommentMessage['resolvedDocuments'] | undefined;
  pending: boolean;
  active: boolean;
  id?: string;
}) {
  const pageList = useOptionalPageList();
  function fileLink(target: string, anchor: string | null) {
    const resolved = resolvedDocuments?.find((item) => item.target === target);
    if (resolved === undefined) {
      if (!pending || pageList === null) return null;
      const path = commentFilePath(target, pageList.pages);
      const hash = hashIfListed(pageList.documentIndex, path, anchor);
      return hash === null ? null : { docName: path, hash };
    }
    const docName = commentDocName(resolved);
    if (docName === null || resolved.path === null) return null;
    return { docName, hash: hashFromDocPath(DocumentPathSchema.parse(resolved.path), anchor) };
  }
  function renderMention(
    mark: NonNullable<JSONContent['marks']>[number],
    label: string,
  ): ReactNode {
    if (mark.type === 'commentAgent') {
      return (
        <span
          data-agent-id={mark.attrs?.agentId}
          data-agent-mention=""
          className={COMMENT_AGENT_CHIP_CLASS}
        >
          {label}
        </span>
      );
    }
    if (mark.type === 'commentFile') {
      const anchor = mark.attrs?.anchor ?? null;
      const link = fileLink(String(mark.attrs?.target ?? ''), anchor);
      if (link === null) return <span className="text-muted-foreground">{label}</span>;
      return active ? (
        <CommentFileLink {...link} anchor={anchor} label={label} />
      ) : (
        fileAnchor({ ...link, anchor, label })
      );
    }
    const userId = String(mark.attrs?.userId ?? '');
    return (
      <PersonMention
        userId={userId}
        label={label}
        person={resolvedMentions?.find((item) => item.userId === userId)}
        lookUp={(resolvedMentions?.length ?? 0) > 0}
        pending={pending}
      />
    );
  }
  return (
    <div id={id} className="wrap-anywhere space-y-2 text-sm text-foreground">
      <CommentMarkdown
        content={contentFromCommentDraft(draft)}
        renderMention={renderMention}
        previewPageLinks={active}
      />
    </div>
  );
}

export function RemovedNotice({ statusId, undo }: { statusId: string; undo: () => void }) {
  return (
    <>
      <p id={statusId} role="status" className="text-xs text-muted-foreground">
        <Trans>Removed from this device.</Trans>
      </p>
      <div className="flex flex-wrap gap-2" data-outbox-actions="">
        <Button size="sm" variant="outline" aria-describedby={statusId} onClick={undo}>
          <Trans>Undo</Trans>
        </Button>
      </div>
    </>
  );
}

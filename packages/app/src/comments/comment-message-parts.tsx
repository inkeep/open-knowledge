import {
  type CommentMessage,
  type CommentThread,
  commentPath,
} from '@inkeep/openknowledge-core/comments-api';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import { LockKeyhole } from 'lucide-react';
import { type ReactNode, useRef, useState } from 'react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import { useOptionalPageList } from '@/components/PageListContext';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipTrigger } from '@/components/ui/base-tooltip';
import { buildAwarenessUser } from '@/editor/awareness-user';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { InternalDocPreviewTooltipContent } from '@/editor/link-preview/InternalDocPreviewCard';
import { useInternalDocPreview } from '@/editor/link-preview/use-internal-doc-preview';
import { useMentionNames } from '@/hooks/use-mention-name';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { routeHref } from '@/lib/app-route';
import { hashFromDocPath, hashIfListed } from '@/lib/doc-hash';
import { getPointerPositionVersion } from '@/lib/input-modality';
import { cn } from '@/lib/utils';
import { HumanAvatarFace } from '@/presence/HumanAvatarFace';
import { useIdentity } from '@/presence/identity';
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

export const COMMENT_MESSAGE_ITEM_CLASS = 'flex min-w-0 flex-col gap-1';

export const COMMENT_MESSAGE_BODY_CLASS =
  'group/comment-message relative flex min-w-0 flex-col gap-1';

export const COMMENT_CARD_CLASS =
  'group/thread-card relative rounded-lg border border-transparent bg-card';

export const COMMENT_ANCHOR_RULE_CLASS = 'border-s-2 border-s-muted-foreground/30';

const HOVER_TOOLBAR_PLACEMENT = {
  thread: 'end-1.5 top-1.5 group-hover/thread-card:opacity-100 [@media(hover:none)]:-my-2',
  message: '-top-1 end-0 group-hover/comment-message:opacity-100',
  agent: '-top-1 end-0 group-hover/comment-agent:opacity-100',
} as const;

export function CommentHoverToolbar({
  on,
  children,
}: {
  on: keyof typeof HOVER_TOOLBAR_PLACEMENT;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        'absolute z-10 flex items-center gap-0.5 rounded-md bg-card p-0.5 opacity-0 shadow-[-16px_0_10px_-4px_var(--color-card)] transition-opacity focus-within:opacity-100 motion-reduce:transition-none',
        '[@media(hover:none)]:static [@media(hover:none)]:order-last [@media(hover:none)]:-my-1 [@media(hover:none)]:ms-auto [@media(hover:none)]:shrink-0 [@media(hover:none)]:bg-transparent [@media(hover:none)]:p-0 [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none [@media(hover:none)]:not-group-data-selected/thread-card:not-group-data-unopened-edit/thread-card:not-focus-within:sr-only',
        HOVER_TOOLBAR_PLACEMENT[on],
      )}
    >
      {children}
    </div>
  );
}

export function OwnCommentAvatar() {
  const principal = useOptionalDocumentContext()?.principal;
  const identity = useIdentity();
  if (!principal) return null;
  return (
    <span aria-hidden="true" className="flex shrink-0">
      {principal.source === 'synthesized' ? (
        <HumanAvatarFace
          user={buildAwarenessUser({ principal, identity })}
          className="size-5.5"
          iconSize={14}
          initialClassName="text-2xs"
        />
      ) : (
        <PersonAvatar seed={principal.id} name={principal.displayName} image={null} />
      )}
    </span>
  );
}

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
  at,
  marks,
  tools,
}: {
  metaId?: string;
  author: ReactNode;
  avatar?: ReactNode;
  at: string | number | undefined;
  marks?: ReactNode;
  tools?: ReactNode;
}) {
  const { i18n } = useLingui();
  const now = useActivityClock();
  const time = at !== undefined && (
    <time dateTime={typeof at === 'number' ? new Date(at).toISOString() : at}>
      {formatCommentTimestamp(at, i18n.locale, now)}
    </time>
  );
  return (
    <div className="flex min-h-6 min-w-0 items-start gap-2">
      {avatar ? <span className="flex h-6 shrink-0 items-center">{avatar}</span> : null}
      <div
        id={metaId}
        className="min-w-0 wrap-anywhere py-0.75 text-xs leading-4.5 text-muted-foreground [&>time]:inline-block [&>time]:max-w-full"
      >
        <span className="font-medium text-1sm text-foreground">{author}</span>
        {time && (
          <>
            <MetaDot />
            {time}
          </>
        )}
        {marks}
      </div>
      {tools}
    </div>
  );
}

function MetaDot() {
  return (
    <>
      {' '}
      <span aria-hidden="true">·</span>{' '}
    </>
  );
}

export function CommentCornerLabel({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap text-[11px] text-muted-foreground [&_svg]:size-3">
      {children}
    </span>
  );
}

export function showsPrivateLabel(visibility: CommentThread['visibility'] | undefined): boolean {
  return commentAudience().canChoose && visibility === 'private';
}

export function CommentVisibilityLabel({
  visibility,
}: {
  visibility: CommentThread['visibility'] | undefined;
}) {
  if (!showsPrivateLabel(visibility)) return null;
  return (
    <CommentCornerLabel>
      <LockKeyhole aria-hidden="true" />
      <Trans>Only me</Trans>
    </CommentCornerLabel>
  );
}

export function CommentCardTopRow({
  anchor,
  corner,
  tools,
}: {
  anchor: ReactNode;
  corner: ReactNode;
  tools?: ReactNode;
}) {
  if (!anchor && !corner) {
    return (
      tools && (
        <div className="contents [@media(hover:none)]:group-data-selected/thread-card:flex [@media(hover:none)]:group-data-unopened-edit/thread-card:flex [@media(hover:none)]:focus-within:flex">
          {tools}
        </div>
      )
    );
  }
  return (
    <div className="flex min-w-0 items-start gap-2">
      {tools}
      <div className="flex min-w-0 flex-1">{anchor}</div>
      {corner}
    </div>
  );
}

export function CommentAnchorQuote({ text }: { text: string }) {
  return (
    <div
      className={cn(
        'w-full px-2.5 py-0.5 text-1sm text-muted-foreground',
        COMMENT_ANCHOR_RULE_CLASS,
      )}
    >
      <span className="line-clamp-2">“{text}”</span>
    </div>
  );
}

export function CommentMessageMark({ children }: { children: ReactNode }) {
  return (
    <>
      <MetaDot />
      <span>{children}</span>
    </>
  );
}

interface FileLinkProps {
  documentPath: string;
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
  const dismissedAtPointerVersion = useRef<number | null>(null);
  const preview = useInternalDocPreview({
    documentPath: props.documentPath,
    anchor: props.anchor,
    enabled: open,
  });
  return (
    <Tooltip
      open={open}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) {
          if (
            details.reason === 'trigger-hover' &&
            dismissedAtPointerVersion.current === getPointerPositionVersion()
          ) {
            details.cancel();
            return;
          }
          dismissedAtPointerVersion.current = null;
        } else if (details.reason === 'escape-key') {
          dismissedAtPointerVersion.current = getPointerPositionVersion();
        }
        setOpen(nextOpen);
      }}
    >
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
      return hash === null ? null : { documentPath: path, hash };
    }
    const documentPath = commentPath(resolved);
    if (documentPath === null || resolved.path === null) return null;
    return { documentPath, hash: hashFromDocPath(DocumentPathSchema.parse(resolved.path), anchor) };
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
        person={resolvedMentions?.find((item) => item.id === userId)}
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

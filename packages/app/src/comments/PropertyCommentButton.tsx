import {
  type CommentVisibility,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquarePlus } from 'lucide-react';
import { useRef, useState } from 'react';
import { heldControlProps, useWriteHoldNotice } from '@/components/BrainOpenStatus';
import { useFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { SegmentedRadioGroup, SegmentedRadioItem } from '@/components/ui/base-radio-group';
import { Textarea } from '@/components/ui/textarea';
import { useDocumentAccess } from '@/editor/document-access';
import { CommentAccountWait, useCommentAccountWait } from './CommentAccountWait';
import { useCommentedDocId, useCommentedPath } from './CommentedDocContext';
import { commentAudience, commentDraftVisibility } from './comment-audience';
import { propertyAddress } from './property-address';
import { useCommentsAvailable } from './provider';
import { revealComments } from './reveal-queue';
import { UnreadableCommentDraft } from './UnreadableCommentDraft';
import { useCommentComposer } from './use-comment-composer';
import { useCommentDraft } from './use-comment-draft';

export function PropertyCommentButton({
  propertyKey,
  propertyPath = [],
}: {
  propertyKey: string;
  propertyPath?: readonly (string | number)[];
}) {
  'use no memo';
  const commentsAvailable = useCommentsAvailable();
  const { canComment } = useDocumentAccess();
  const available = commentsAvailable && canComment;
  const hold = useWriteHoldNotice('comment');
  const { t } = useLingui();
  const audience = commentAudience();
  const documentPath = useCommentedPath();
  const docId = useCommentedDocId();
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const baseId = JSON.stringify(['property', docId, propertyKey, propertyPath]);
  const persisted = useCommentDraft({
    id: baseId,
    kind: 'property',
    docId: docId ?? '',
    enabled: available && docId !== null,
    targetContext: { key: propertyKey, path: [...propertyPath] },
    audience,
  });
  const draft = persisted.value.body;
  const setDraft = (body: string) => persisted.setValue({ ...persisted.value, body });
  const visibility = commentDraftVisibility(audience, persisted.value.visibility);
  const setVisibility = (next: CommentVisibility) =>
    persisted.setValue({ ...persisted.value, visibility: next });
  const composer = useCommentComposer(persisted.revision);
  const accountWait = useCommentAccountWait(persisted.waitingOn);
  const [closeFailed, setCloseFailed] = useState(false);
  const failure =
    composer.state.kind === 'refused'
      ? t`The comment could not be saved on this device. Try again.`
      : closeFailed
        ? t`Unfinished text could not be saved on this device. Retry or close without recovery.`
        : null;
  useFailureToast(failure);

  const address = propertyAddress(propertyKey, propertyPath);
  async function close() {
    try {
      await persisted.flush();
      setOpen(false);
    } catch {
      composer.dismiss();
      setCloseFailed(!persisted.setAside);
    }
  }

  async function post() {
    const body = draft.trim();
    if (body.length === 0 || documentPath === null) return;
    if (
      docId === null ||
      hold !== null ||
      persisted.setAside ||
      persisted.acknowledged ||
      persisted.waitingOn === 'account'
    )
      return;
    const submittedRevision = persisted.revision;
    if (!composer.begin('submit', submittedRevision)) return;
    setCloseFailed(false);
    try {
      const queued = await persisted.enqueue(submittedRevision, {
        kind: 'create',
        operationId: crypto.randomUUID(),
        clientCreatedAt: Date.now(),
        payload: {
          documentId: docId,
          target: { kind: 'property', key: propertyKey, path: [...propertyPath] },
          visibility,
          body: serializeCommentDraft(draft, []),
        },
      });
      if (!queued) throw new Error('The comment changed before it could be queued.');
    } catch {
      composer.refused('not-saved');
      return;
    }
    composer.enqueued();
    setOpen(false);
    revealComments('doc', documentPath);
  }

  if (documentPath === null || !available) return null;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else void close();
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            data-testid="property-comment-button"
            data-key={address}
            aria-label={t`Comment on ${address}`}
            variant="ghost"
            size="icon-sm"
            className="flex shrink-0 items-center justify-center rounded text-muted-foreground/0 hover:bg-muted hover:text-foreground focus-visible:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:text-muted-foreground pointer-coarse:text-muted-foreground pointer-coarse:group-not-data-read-only/property:not-group-focus-within/property:not-data-popup-open:sr-only"
          />
        }
      >
        <MessageSquarePlus className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent
        aria-label={t`Comment on ${address}`}
        align="end"
        className="flex w-96 max-w-[calc(100vw-1rem)] flex-col gap-2 p-3"
      >
        <p className="truncate text-[11px] text-muted-foreground">
          <Trans>
            On <span className="font-mono">{address}</span>
          </Trans>
        </p>
        <Textarea
          ref={inputRef}
          autoFocus
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              void close();
              return;
            }
            if (e.key !== 'Enter' || e.shiftKey) return;
            if (e.nativeEvent.isComposing) return;
            e.preventDefault();
            void post();
          }}
          placeholder={t`Add a comment`}
          className="min-h-16 resize-none text-sm"
        />
        {persisted.acknowledged && (
          <p role="alert" className="text-xs text-destructive">
            <Trans>Comment posted, but local recovery data could not be cleared.</Trans>
          </p>
        )}
        {persisted.setAside ? (
          <UnreadableCommentDraft onSetAside={persisted.setAside} inputRef={inputRef} />
        ) : (
          persisted.error !== null && (
            <p role="alert" className="text-xs text-destructive">
              <Trans>Unfinished text could not be saved on this device.</Trans>
            </p>
          )
        )}
        <CommentAccountWait wait={accountWait} />
        {((persisted.error !== null && (!persisted.setAside || persisted.dirty)) ||
          failure !== null) && (
          <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
            <Trans>Close without recovery</Trans>
          </Button>
        )}
        {failure !== null && (
          <p role="alert" className="text-xs text-destructive">
            {failure}
          </p>
        )}
        {hold !== null && (
          <p id={hold.reasonId} className="text-xs text-muted-foreground">
            {hold.reason}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {audience.canChoose && (
            <SegmentedRadioGroup
              value={visibility}
              onValueChange={(value) => setVisibility(value)}
              className="me-auto shrink-0"
              aria-label={t`Who can see this comment?`}
            >
              <SegmentedRadioItem value="shared">
                <Trans>Everyone</Trans>
              </SegmentedRadioItem>
              <SegmentedRadioItem value="private">
                <Trans>Only me</Trans>
              </SegmentedRadioItem>
            </SegmentedRadioGroup>
          )}
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost-mono" onClick={() => void close()}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              size="sm"
              {...heldControlProps(hold ?? accountWait)}
              className="aria-disabled:opacity-50"
              onClick={() => void post()}
              disabled={
                draft.trim().length === 0 ||
                composer.inFlight ||
                docId === null ||
                composer.state.kind === 'queued' ||
                Boolean(persisted.setAside) ||
                persisted.acknowledged
              }
            >
              <Trans>Add Comment</Trans>
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

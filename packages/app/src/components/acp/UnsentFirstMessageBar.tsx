import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useEffect, useId, useRef } from 'react';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import {
  attachmentKey,
  type FirstMessage,
  firstMessageWording,
  type UnsentFirstMessageOffer,
} from '@/lib/acp/unsent-first-message';
import { cn } from '@/lib/utils';

const PREVIEW_BOX =
  'subtle-scrollbar max-h-12 overflow-y-auto rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid';

export function UnsentFirstMessageBar({
  message,
  headline,
  note,
  offer,
  sending,
  problem,
  onSend,
  onDiscard,
}: {
  readonly message: FirstMessage;
  readonly headline: string;
  readonly note: string | null;
  readonly offer: UnsentFirstMessageOffer;
  readonly sending: boolean;
  readonly problem: string | null;
  readonly onSend: () => void;
  readonly onDiscard: () => void;
}): ReactNode {
  const { t } = useLingui();
  const headlineId = useId();
  const wordingRef = useRef<HTMLElement>(null);
  const filesRef = useRef<HTMLUListElement>(null);
  const sendFocusedAtRemoval = useRef(false);
  const watchSend = (node: HTMLButtonElement) => {
    sendFocusedAtRemoval.current = false;
    return () => {
      sendFocusedAtRemoval.current = node.ownerDocument.activeElement === node;
    };
  };
  const offersSend = offer === 'send' || offer === 'new-chat';
  useEffect(() => {
    if (offersSend || !sendFocusedAtRemoval.current) return;
    sendFocusedAtRemoval.current = false;
    const focused = document.activeElement;
    if (focused === null || focused === document.body)
      (wordingRef.current ?? filesRef.current)?.focus();
  }, [offersSend]);
  const wording = firstMessageWording(message);
  const seen = new Map<string, number>();
  const files = (message.attachments ?? []).map((part) => {
    const base = attachmentKey(part);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: `${base}#${count}`, name: escapeNameForDisplay(part.name) };
  });
  return (
    <div
      className="flex flex-col gap-1 border-t bg-muted/40 px-3 py-1.5 text-xs"
      data-testid="agent-thread-unsent-first-message"
    >
      <div className="flex items-center gap-2">
        <span id={headlineId} className="min-w-0 flex-1 text-muted-foreground">
          {headline}
        </span>
        {offersSend ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 shrink-0 text-xs"
            disabled={sending}
            focusableWhenDisabled
            aria-busy={sending}
            onClick={onSend}
            ref={watchSend}
            data-testid="agent-thread-unsent-first-message-send"
          >
            {sending ? <Spinner className="size-3" aria-hidden="true" /> : null}
            <span>{offer === 'new-chat' ? t`Send in new chat` : t`Send it`}</span>
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 shrink-0 text-xs"
          disabled={sending}
          focusableWhenDisabled
          onClick={onDiscard}
          data-testid="agent-thread-unsent-first-message-discard"
        >
          {t`Discard`}
        </Button>
      </div>
      {note === null ? null : <p className="break-words text-muted-foreground">{note}</p>}
      {problem === null ? null : <p className="break-words text-destructive">{problem}</p>}
      {wording === '' ? null : (
        <section
          ref={wordingRef}
          aria-labelledby={headlineId}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — a long message scrolls inside this bounded box, and Safari leaves overflow:auto elements out of the tab order.
          tabIndex={0}
          className={PREVIEW_BOX}
          data-testid="agent-thread-unsent-first-message-details"
        >
          <p className="whitespace-pre-wrap break-words text-foreground/80">{wording}</p>
        </section>
      )}
      {files.length === 0 ? null : (
        <ul
          ref={filesRef}
          aria-label={t`Attached files`}
          // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — a long file list scrolls inside this bounded box, and Safari leaves overflow:auto elements out of the tab order.
          tabIndex={0}
          className={cn(PREVIEW_BOX, 'list-disc ps-4 text-muted-foreground')}
        >
          {files.map((file) => (
            <li key={file.key} className="break-all">
              <bdi>{file.name}</bdi>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

import type { BrainOpenCheckFailure } from '@inkeep/openknowledge-core/schemas/cc1';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { TriangleAlertIcon } from 'lucide-react';
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react';
import { RestartServerButton } from '@/components/RestartServerButton';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { type BrainOpenState, useBrainOpenState } from '@/lib/brain-open-store';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { importBrainAgain, useImportAgainState } from '@/lib/import-again';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';

type FailedBrainOpen = Extract<BrainOpenState, { phase: 'failed' }>;

function canRestartServer(): boolean {
  return window.okDesktop !== undefined && brainCapabilities().restartServer;
}

export function BrainOpenStatus() {
  const { t } = useLingui();
  const state = useBrainOpenState();
  const [heldEarlier, setHeldEarlier] = useState(false);
  if (state.phase !== 'open' && !heldEarlier) setHeldEarlier(true);

  const announcement =
    state.phase === 'checking'
      ? t`Finishing opening. You can edit in a few seconds.`
      : state.phase === 'open' && heldEarlier
        ? t`Ready for editing.`
        : '';

  return (
    <>
      <p role="status" className="sr-only" data-testid="project-open-announcer">
        {announcement}
      </p>
      {state.phase === 'checking' ? (
        <BrainOpenCheckingLine done={state.done} total={state.total} />
      ) : state.phase === 'failed' ? (
        <BrainOpenFailedBanner state={state} />
      ) : null}
    </>
  );
}

function BrainOpenCheckingLine({ done, total }: { done: number; total: number }) {
  const { i18n, t } = useLingui();
  const checked = new Intl.NumberFormat(i18n.locale).format(done);
  return (
    <div
      data-testid="project-open-status"
      className="flex shrink-0 items-center gap-3 border-b border-border bg-muted/35 px-3 py-2 text-muted-foreground text-sm"
    >
      <Spinner aria-hidden="true" className="size-3.5 shrink-0" />
      <p className="min-w-0 break-words">{t`Finishing opening. You can edit in a few seconds.`}</p>
      {total > 0 && (
        <p className="ms-auto shrink-0 text-xs tabular-nums">
          {t`Checking ${checked} of ${plural(total, { one: '# page', other: '# pages' })}`}
        </p>
      )}
    </div>
  );
}

function BrainOpenFailedBanner({ state }: { state: FailedBrainOpen }) {
  const { t } = useLingui();
  const detailsId = useId();
  const bannerRef = useRef<HTMLDivElement>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const importAgain = useImportAgainState();
  const pending = importAgain === 'starting' || importAgain === 'running';
  const startCommand = `${okCliCommandName()} start`;
  const [first] = state.failures;
  const file = escapeNameForDisplay(first.file);
  const others = state.failureCount - 1;
  const notListed = state.failureCount - state.failures.length;
  const mismatchText: Record<BrainOpenCheckFailure['mismatch'], string> = {
    'stored-copy': t`Its stored copy doesn't match the file.`,
    history: t`Its saved edit history doesn't match the file.`,
  };

  useLayoutEffect(() => {
    const banner = bannerRef.current;
    return () => {
      if (banner === null || !banner.contains(document.activeElement)) return;
      const documentArea = banner.parentElement?.querySelector<HTMLElement>('[data-editor-region]');
      requestAnimationFrame(() => documentArea?.focus());
    };
  }, []);

  return (
    <div ref={bannerRef} data-testid="project-open-failed" className="shrink-0 border-b bg-card">
      <Alert variant="destructive" className="rounded-none border-0 px-3">
        <TriangleAlertIcon aria-hidden="true" />
        <AlertTitle>{t`This brain couldn't finish opening, so editing is off.`}</AlertTitle>
        <AlertDescription>
          <p>
            {others === 0
              ? t`OpenKnowledge's copy of ${file} doesn't match the file. Your files on disk are unchanged.`
              : t`OpenKnowledge's copies of ${file} and ${plural(others, { one: '# other file', other: '# other files' })} don't match the files. Your files on disk are unchanged.`}
          </p>
        </AlertDescription>
      </Alert>
      <div className="ps-9 pe-3 pb-2 text-destructive/90 text-sm">
        <p role="status" className={pending ? 'mb-2 text-muted-foreground' : undefined}>
          {pending ? t`Importing again…` : null}
        </p>
        <p
          role="alert"
          className={importAgain === 'failed' || importAgain === 'stopped' ? 'mb-2' : undefined}
        >
          {importAgain === 'failed' ? (
            t`Couldn't start importing again.`
          ) : importAgain === 'stopped' ? (
            <>
              <span>{t`The server stopped before the import finished.`}</span>
              {canRestartServer() ? null : (
                <>
                  {' '}
                  <span>
                    <Trans>
                      Run <code className="inline-code">{startCommand}</code> again to reopen this
                      brain.
                    </Trans>
                  </span>
                </>
              )}
            </>
          ) : null}
        </p>
        <div className="flex flex-wrap gap-2">
          {importAgain === 'stopped' ? (
            <RestartServerButton primary />
          ) : (
            <ImportAgainButton
              pending={pending}
              onClick={() => {
                if (!pending) void importBrainAgain(state);
              }}
            />
          )}
          <Button
            size="sm"
            variant="outline-mono"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            {detailsOpen ? t`Hide details` : t`Show details`}
          </Button>
        </div>
        <ul id={detailsId} hidden={!detailsOpen} className="mt-2 space-y-1 text-xs">
          {state.failures.map((failure) => (
            <li key={failure.file}>
              <span className="font-medium">{escapeNameForDisplay(failure.file)}</span>{' '}
              {mismatchText[failure.mismatch]}
            </li>
          ))}
          {notListed > 0 ? (
            <li>{t`And ${plural(notListed, { one: '# more file', other: '# more files' })}`}</li>
          ) : null}
        </ul>
      </div>
    </div>
  );
}

function ImportAgainButton({ pending, onClick }: { pending: boolean; onClick: () => void }) {
  const { t } = useLingui();
  const buttonRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const button = buttonRef.current;
    const actions = button?.parentElement ?? null;
    return () => {
      if (actions === null || document.activeElement !== button) return;
      requestAnimationFrame(() => {
        if (actions.isConnected) actions.querySelector<HTMLElement>('button')?.focus();
      });
    };
  }, []);

  return (
    <Button
      ref={buttonRef}
      size="sm"
      className="aria-disabled:pointer-events-none aria-disabled:opacity-50 aria-disabled:active:translate-y-0"
      aria-disabled={pending}
      onClick={onClick}
    >
      {pending ? <Spinner aria-hidden="true" className="size-3" /> : null}
      <span>{t`Import again`}</span>
    </Button>
  );
}

export interface WriteHoldNotice {
  readonly reason: string;
  readonly reasonId: string;
}

export type HeldWrite = 'edit' | 'comment' | 'comment-sent-on-connect';

export function useWriteHoldNotice(write: HeldWrite): WriteHoldNotice | null {
  const { t } = useLingui();
  const { writeHold, canEdit, canComment } = useDocumentAccess();
  const reasonId = useId();
  const settingUp = usePresentedPendingBrain() !== null;
  const commenting = write !== 'edit';
  if (!(commenting ? canComment : canEdit)) return null;
  if (write === 'comment' && settingUp)
    return { reason: t(BRAIN_SETUP_UNAVAILABLE_MESSAGE), reasonId };
  switch (writeHold) {
    case null:
      return null;
    case 'checking':
      return {
        reason: commenting
          ? t`You can comment in a few seconds.`
          : t`Finishing opening. You can edit in a few seconds.`,
        reasonId,
      };
    case 'failed':
      return {
        reason: commenting
          ? t`This brain couldn't finish opening, so commenting is off.`
          : t`This brain couldn't finish opening, so editing is off.`,
        reasonId,
      };
  }
}

export function heldControlProps(notice: WriteHoldNotice | null): {
  'aria-disabled'?: true;
  'aria-describedby'?: string;
} {
  return notice === null ? {} : { 'aria-disabled': true, 'aria-describedby': notice.reasonId };
}

export function HeldTooltipLabel({
  hold,
  children,
}: {
  hold: WriteHoldNotice | null;
  children: ReactNode;
}) {
  if (hold === null) return children;
  return (
    <span className="flex max-w-64 flex-col gap-0.5">
      <span>{children}</span>
      <span className="opacity-80">{hold.reason}</span>
    </span>
  );
}

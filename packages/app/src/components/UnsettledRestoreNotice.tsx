import { Trans, useLingui } from '@lingui/react/macro';
import { InfoIcon, TriangleAlertIcon } from 'lucide-react';
import { type FocusEvent, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import {
  checkUnsettledRestore,
  dismissUnsettledRestore,
  type UnsettledRestorePhase,
  useUnsettledRestore,
} from '@/lib/history-restore';

type ShownPhase = Exclude<UnsettledRestorePhase, 'sending'>;

const WARNING_CLASS =
  'rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-xs text-warning';
const NEUTRAL_CLASS =
  'rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground';

export function UnsettledRestoreNotice({
  documentPath,
  onFocusLeave,
}: {
  documentPath: string;
  onFocusLeave: () => void;
}) {
  const { t } = useLingui();
  const restore = useUnsettledRestore(documentPath);
  const phase: ShownPhase | null =
    restore === null || restore.phase === 'sending' ? null : restore.phase;
  const [retrying, setRetrying] = useState(false);
  if (retrying && phase !== 'checking') setRetrying(false);
  const showActions =
    phase === 'check-failed' || phase === 'not-applied' || (phase === 'checking' && retrying);
  const noticeRef = useRef<HTMLDivElement | null>(null);
  const dismissRef = useRef<HTMLButtonElement | null>(null);
  const focusInside = useRef(false);

  useLayoutEffect(() => {
    if (!focusInside.current) return;
    const active = document.activeElement;
    if (active !== null && active !== document.body && noticeRef.current?.contains(active)) return;
    if (dismissRef.current?.isConnected) {
      dismissRef.current.focus();
      return;
    }
    focusInside.current = false;
    onFocusLeave();
  });

  const detail = {
    checking: t`Checking the page…`,
    'check-failed': t`Couldn't check the page. The earlier restore may still have landed, so look at the page before you restore again.`,
    'not-applied': t`The page doesn't match that version. Restore it again if you still need it.`,
  } satisfies Record<ShownPhase, string>;
  const cancelled =
    restore !== null && restore.phase !== 'sending' && restore.cause === 'cancelled';

  function noteFocusLeaving(event: FocusEvent<HTMLDivElement>) {
    const notice = event.currentTarget;
    const next = event.relatedTarget;
    if (next instanceof Node) {
      if (!notice.contains(next)) focusInside.current = false;
      return;
    }
    const left = event.target;
    queueMicrotask(() => {
      if (left.isConnected && !notice.contains(document.activeElement)) focusInside.current = false;
    });
  }

  return (
    <div className={phase === null ? undefined : 'px-2 pt-2'}>
      <div
        ref={noticeRef}
        data-testid="timeline-restore-unsettled"
        className={phase === null ? undefined : cancelled ? NEUTRAL_CLASS : WARNING_CLASS}
        onFocusCapture={() => {
          focusInside.current = true;
        }}
        onBlurCapture={noteFocusLeaving}
      >
        <div role="status" className={phase === null ? undefined : 'flex items-start gap-1.5'}>
          {phase === null ? null : (
            <>
              {phase === 'checking' ? (
                <Spinner aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              ) : cancelled ? (
                <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>
                <span className="block font-medium">
                  {cancelled
                    ? t`You cancelled the restore after it was sent.`
                    : t`There was a problem restoring an earlier version.`}
                </span>
                <span className="block">{detail[phase]}</span>
              </span>
            </>
          )}
        </div>
        {showActions ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {phase === 'not-applied' ? null : (
              <Button
                key="try-again"
                size="sm"
                variant="outline"
                aria-disabled={phase === 'checking' || undefined}
                onClick={() => {
                  if (phase !== 'check-failed') return;
                  setRetrying(true);
                  void checkUnsettledRestore(documentPath);
                }}
              >
                {phase === 'checking' ? <Spinner aria-hidden="true" className="size-3" /> : null}
                <span>
                  <Trans>Try again</Trans>
                </span>
              </Button>
            )}
            <Button
              key="dismiss"
              ref={dismissRef}
              size="sm"
              variant="ghost"
              onClick={() => dismissUnsettledRestore(documentPath)}
            >
              <Trans>Dismiss</Trans>
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

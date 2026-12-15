import { msg, t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useSyncExternalStore } from 'react';
import { CopyStatus } from '@/components/copy/copy-trigger';
import { useCopyAction } from '@/components/copy/use-copy';
import { Button } from '@/components/ui/base-button';
import { Progress } from '@/components/ui/base-progress';
import type { BugReportSendManager, BugReportSendOperation } from '@/lib/bug-report-send-manager';
import { formatBundleSize } from '@/lib/bug-report-support';
import { revealInFileManagerMessage } from '@/lib/platform-labels';
import { type ToastAction, type ToastId, toast, toastId } from '@/lib/toast';

const RESOLVED_AUTO_DISMISS_MS = 8_000;

interface BugReportSendToastActions {
  readonly retry: (operationId: string) => void;
  readonly openExternal: (url: string) => void;
  readonly revealInFileManager: (zipPath: string) => void;
}

export interface BugReportSendToastContext {
  readonly manager: BugReportSendManager;
  readonly actions: BugReportSendToastActions;
  readonly platform?: string | null;
}

export function showBugReportSendToast(
  operation: BugReportSendOperation,
  { manager, actions, platform }: BugReportSendToastContext,
): void {
  const id = toastId(operation.operationId);
  const held = { id, lifetime: { kind: 'until-closed' } } as const;

  switch (operation.status) {
    case 'sending':
      toast.show({
        ...held,
        title: <Trans>Sending report</Trans>,
        tone: 'info',
        leading: 'spinner',
        description: <SendingProgress operationId={operation.operationId} manager={manager} />,
      });
      return;
    case 'sent':
      showSentReportToast(id, operation.reference);
      return;
    case 'email-draft':
      toast.show({
        ...held,
        title: <Trans>Send your report by email</Trans>,
        tone: 'info',
        description: (
          <Trans>
            Nothing was uploaded. The report stays on this computer until you email it to us.
          </Trans>
        ),
        actions: {
          main: emailDraftAction(operation.mailtoUrl, actions.openExternal),
          others: [revealBundleAction(operation.zipPath, platform, actions.revealInFileManager)],
        },
      });
      return;
    case 'failed': {
      const { mailtoUrl, zipPath, operationId } = operation;
      const others = [revealBundleAction(zipPath, platform, actions.revealInFileManager)];
      if (mailtoUrl !== undefined) {
        others.push({ key: 'email-draft', ...emailDraftAction(mailtoUrl, actions.openExternal) });
      }
      toast.show({
        ...held,
        title: <Trans>Couldn't send the report</Trans>,
        tone: 'error',
        description: <Trans>Your report is saved on this computer, so nothing was lost.</Trans>,
        actions: {
          main: { kind: 'retry', onSelect: () => actions.retry(operationId) },
          others,
        },
      });
      return;
    }
    case 'already-sending':
      toast.show({
        id,
        title: t`Already sending this report`,
        tone: 'info',
        lifetime: { kind: 'timed', ms: RESOLVED_AUTO_DISMISS_MS },
        description: t`This report is already on its way. Its result will appear in your bug report history.`,
      });
      return;
    default:
      assertNeverSendStatus(operation);
  }
}

function assertNeverSendStatus(operation: never): never {
  throw new Error(`Unhandled bug report send status: ${JSON.stringify(operation)}`);
}

function SendingProgress({
  operationId,
  manager,
}: {
  operationId: string;
  manager: BugReportSendManager;
}) {
  const { t } = useLingui();
  const operation = useSyncExternalStore(manager.subscribe, () => manager.get(operationId));
  if (operation?.status !== 'sending') return null;
  return (
    <div className="flex flex-col gap-1.5">
      <span>
        <Trans>{formatBundleSize(operation.zipSizeBytes)} total</Trans>
      </span>
      <Progress
        value={null}
        indeterminateFillPercent={operation.fillPercent}
        aria-label={t`Sending report`}
        className="not-forced-colors:[&_[data-slot=progress-indicator]]:bg-current [&_[data-slot=progress-track]]:h-1.5 not-forced-colors:[&_[data-slot=progress-track]]:bg-current/15"
      />
    </div>
  );
}

export function showSentReportToast(id: ToastId, reference: string, details?: ReactNode) {
  const referenceId = `${id}-reference`;
  toast.show({
    id,
    title: t`Thanks for the report!`,
    tone: 'success',
    lifetime: { kind: 'timed', ms: RESOLVED_AUTO_DISMISS_MS },
    description: (
      <>
        <Trans>We've filed it with the team and attached your logs.</Trans>{' '}
        <span className="inline-flex max-w-full items-center gap-1.5">
          <span className="shrink-0 text-xs">
            <Trans>Reference</Trans>
          </span>
          <span
            id={referenceId}
            className="min-w-0 select-all truncate font-mono font-medium text-xs tracking-wide"
          >
            {reference}
          </span>
        </span>
        {details}
      </>
    ),
    actions: {
      main: {
        kind: 'owned',
        control: <CopyReportReference reference={reference} referenceId={referenceId} />,
      },
    },
  });
}

function CopyReportReference({
  reference,
  referenceId,
}: {
  reference: string;
  referenceId: string;
}) {
  const { t } = useLingui();
  const copyReference = useCopyAction(reference, { valueId: referenceId });
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <Button
        variant="outline"
        size="sm"
        className="h-auto min-h-7 max-w-full whitespace-normal wrap-anywhere focus-visible:outline-hidden"
        onClick={copyReference.copy}
      >
        {t`Copy reference`}
      </Button>
      <CopyStatus state={copyReference.state} note="line" showCopied />
    </div>
  );
}

function emailDraftAction(url: string, openExternal: (url: string) => void): ToastAction {
  return {
    kind: 'leave-app',
    label: msg`Open email draft`,
    onSelect: () => openExternal(url),
    completion: 'keep',
  };
}

function revealBundleAction(
  zipPath: string,
  platform: string | null | undefined,
  reveal: (zipPath: string) => void,
): ToastAction & { key: string } {
  return {
    key: 'reveal-bundle',
    kind: 'leave-app',
    label: revealInFileManagerMessage(platform),
    onSelect: () => reveal(zipPath),
    completion: 'keep',
  };
}

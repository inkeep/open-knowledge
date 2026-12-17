import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { msg, t } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { knownSignedInAccount } from '@/cloud-web/shell-data';
import { showSentReportToast } from '@/components/BugReportSendToast';
import {
  type CloudDetailedDiagnosticsOutcome,
  saveCloudBugReportFile,
} from '@/lib/cloud-bug-report';
import {
  type CloudBugReportFailure,
  type CloudBugReportSendManager,
  type CloudBugReportSendOperation,
  cloudBugReportFailureRetries,
  cloudBugReportSendManager,
} from '@/lib/cloud-bug-report-send';
import { queryClient } from '@/lib/data/query-client';
import { hasAccountSessionEnded, pageAccountChangeNoted, pageAccountId } from '@/lib/page-account';
import { setReportBugPrefill } from '@/lib/report-bug-prefill';
import { isNoticeActive, type ToastAction, type ToastId, toast, toastId } from '@/lib/toast';

function saveReportFile(manager: CloudBugReportSendManager, operationId: string): void {
  try {
    const file = manager.file(operationId);
    if (file !== undefined) saveCloudBugReportFile(file);
  } catch (error) {
    console.warn('[bug-report] the report file could not be made:', error);
    toast.show({
      title: t`Couldn't make the report file.`,
      tone: 'error',
      description: t`Try again, or email support@openknowledge.com and describe what happened.`,
    });
  }
}

function reopenReport(manager: CloudBugReportSendManager, operationId: string, note: string): void {
  manager.discard(operationId);
  setReportBugPrefill(note);
  window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
}

function FailureReason({ reason }: { reason: CloudBugReportFailure }) {
  switch (reason) {
    case 'busy':
      return <Trans>Reporting is busy. Please try again in a minute.</Trans>;
    case 'failed':
      return <Trans>The report could not be confirmed.</Trans>;
    case 'too-large':
      return <Trans>The report was too large to send. Download it to send it another way.</Trans>;
    case 'unconfirmed':
      return (
        <Trans>
          The report may already have been sent, but it couldn't be confirmed, so it won't be sent
          again.
        </Trans>
      );
    default:
      return assertNever(reason);
  }
}

function LeftOutDiagnostics({ outcome }: { outcome: CloudDetailedDiagnosticsOutcome }) {
  switch (outcome) {
    case 'not-ticked':
    case 'included':
      return null;
    case 'empty':
      return (
        <p className="mt-2">
          <Trans>Nothing was recorded, so the report went without detailed diagnostics.</Trans>
        </p>
      );
    case 'no-room':
      return (
        <p className="mt-2">
          <Trans>
            The report had no room left for the detailed diagnostics, so it went without them.
          </Trans>
        </p>
      );
    case 'unreadable':
      return (
        <p className="mt-2">
          <Trans>
            The detailed diagnostics could not be read, so the report went without them.
          </Trans>
        </p>
      );
    default:
      return assertNever(outcome);
  }
}

function showCloudBugReportSendToast(
  operation: CloudBugReportSendOperation,
  manager: CloudBugReportSendManager,
  id: ToastId,
): void {
  const held = { id, lifetime: { kind: 'until-closed' } } as const;
  const { operationId } = operation;
  const discard = () => manager.discard(operationId);
  switch (operation.status) {
    case 'sending':
      toast.show({
        ...held,
        title: <Trans>Sending report</Trans>,
        tone: 'info',
        leading: 'spinner',
      });
      return;
    case 'sent':
      showSentReportToast(
        id,
        operation.reference,
        <LeftOutDiagnostics outcome={operation.detailedDiagnostics} />,
      );
      return;
    case 'failed': {
      const unconfirmed = operation.reason === 'unconfirmed';
      const download = {
        kind: 'act',
        label: unconfirmed
          ? msg`Download the report`
          : msg`Download the report to send it another way`,
        onSelect: () => saveReportFile(manager, operationId),
        completion: 'keep',
      } satisfies ToastAction;
      toast.show({
        ...held,
        title: unconfirmed ? (
          <Trans>Couldn't confirm the report</Trans>
        ) : (
          <Trans>Couldn't send the report</Trans>
        ),
        tone: 'error',
        onDismiss: discard,
        description: (
          <>
            <FailureReason reason={operation.reason} />{' '}
            <Trans>
              Your report is kept on this page until you reload it or close this message.
            </Trans>
            <p className="mt-2">
              {unconfirmed ? (
                <Trans>
                  You don't need to do anything else. If you want, email the file to
                  support@openknowledge.com and mention that it may repeat an earlier report. It
                  doesn't contain the screenshot, your images or the screen recording, so attach any
                  of them yourself.
                </Trans>
              ) : (
                <Trans>
                  Email the file to support@openknowledge.com. It doesn't contain the screenshot,
                  your images or the screen recording, so attach any of them yourself.
                </Trans>
              )}
              {operation.detailedDiagnostics === 'included' && (
                <>
                  {' '}
                  <span>
                    <Trans>
                      It does contain the detailed diagnostics that went with the report, with known
                      secrets removed.
                    </Trans>
                  </span>
                </>
              )}
            </p>
          </>
        ),
        actions: cloudBugReportFailureRetries(operation.reason)
          ? {
              main: { kind: 'retry', onSelect: () => manager.retry(operationId) },
              others: [{ ...download, key: 'download' }],
            }
          : { main: download },
      });
      return;
    }
    case 'unassembled':
      toast.show({
        ...held,
        title: <Trans>Couldn't put the report together</Trans>,
        tone: 'error',
        onDismiss: discard,
        description: (
          <Trans>
            Nothing was sent. Open the report again to send your description; add any images or
            screen recording again.
          </Trans>
        ),
        actions: {
          main: {
            kind: 'act',
            label: msg`Open the report again`,
            onSelect: () => reopenReport(manager, operationId, operation.note),
          },
        },
      });
      return;
    default:
      assertNever(operation);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled Cloud bug report toast state: ${JSON.stringify(value)}`);
}

function holdPageWhileSending(event: BeforeUnloadEvent): void {
  event.preventDefault();
}

interface ReportToastPresentation {
  readonly accountId: string | null;
  readonly id: ToastId;
  operation: CloudBugReportSendOperation;
  suspended: boolean;
}

export function installCloudBugReportSendToasts(
  manager: CloudBugReportSendManager = cloudBugReportSendManager,
): () => void {
  const shown = new Map<string, ReportToastPresentation>();
  let holding = false;
  const hold = (sending: boolean) => {
    if (sending === holding) return;
    holding = sending;
    if (sending) window.addEventListener('beforeunload', holdPageWhileSending);
    else window.removeEventListener('beforeunload', holdPageWhileSending);
  };

  const present = (operation: CloudBugReportSendOperation, previous?: ReportToastPresentation) => {
    const id =
      previous !== undefined && isNoticeActive(previous.id)
        ? previous.id
        : toastId(crypto.randomUUID());
    const accountId = previous === undefined ? pageAccountId() : previous.accountId;
    shown.set(operation.operationId, { id, operation, accountId, suspended: false });
    showCloudBugReportSendToast(operation, manager, id);
  };

  const stop = manager.subscribe(() => {
    const operations = manager.getSnapshot();
    hold(operations.some((operation) => operation.status === 'sending'));
    const active = new Set(operations.map((operation) => operation.operationId));
    for (const [operationId, { id }] of shown) {
      if (active.has(operationId)) continue;
      shown.delete(operationId);
      toast.clear(id);
    }
    for (const operation of operations) {
      const previous = shown.get(operation.operationId);
      if (previous?.operation === operation) continue;
      if (previous?.suspended) previous.operation = operation;
      else present(operation, previous);
    }
  });
  const stopAccount = queryClient.getQueryCache().subscribe((event) => {
    if (shown.size === 0 || event.type !== 'updated' || event.action.type !== 'success') return;
    const account = knownSignedInAccount();
    if (
      account === undefined ||
      account !== event.action.data ||
      account.id !== pageAccountId() ||
      hasAccountSessionEnded() ||
      pageAccountChangeNoted()
    )
      return;
    for (const previous of shown.values()) {
      if (previous.accountId !== account.id) continue;
      const wasSuspended = previous.suspended;
      previous.suspended = account.deactivatedAt !== null;
      if (
        wasSuspended &&
        !previous.suspended &&
        previous.operation.status === 'failed' &&
        !isNoticeActive(previous.id)
      ) {
        present(previous.operation, previous);
      }
    }
  });
  return () => {
    stopAccount();
    stop();
    for (const { id } of shown.values()) toast.clear(id);
    shown.clear();
    hold(false);
  };
}

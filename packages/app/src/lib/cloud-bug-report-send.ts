import { cloudDiagnosticsBridge } from '@inkeep/openknowledge-core/bug-report-consent';
import {
  type CloudBugReportDraft,
  type CloudBugReportResult,
  type CloudDetailedDiagnosticsOutcome,
  type PreparedCloudBugReport,
  prepareCloudBugReport,
  sendPreparedCloudBugReport,
} from './cloud-bug-report';
import {
  hasAccountSessionEnded,
  pageAccountChangeNoted,
  subscribeAccountSession,
} from './page-account';

export type CloudBugReportFailure = 'busy' | 'too-large' | 'unconfirmed' | 'failed';

export function cloudBugReportFailureRetries(reason: CloudBugReportFailure): boolean {
  switch (reason) {
    case 'busy':
    case 'failed':
      return true;
    case 'too-large':
    case 'unconfirmed':
      return false;
    default:
      return assertNeverFailure(reason);
  }
}

function assertNeverFailure(reason: never): never {
  throw new Error(`Unhandled Cloud bug report failure: ${JSON.stringify(reason)}`);
}

export type CloudBugReportSendOperation =
  | { readonly operationId: string; readonly attempt: number; readonly status: 'sending' }
  | {
      readonly operationId: string;
      readonly attempt: number;
      readonly status: 'sent';
      readonly reference: string;
      readonly detailedDiagnostics: CloudDetailedDiagnosticsOutcome;
    }
  | {
      readonly operationId: string;
      readonly attempt: number;
      readonly status: 'failed';
      readonly reason: CloudBugReportFailure;
      readonly detailedDiagnostics: CloudDetailedDiagnosticsOutcome;
    }
  | {
      readonly operationId: string;
      readonly attempt: number;
      readonly status: 'unassembled';
      readonly note: string;
    };

export interface CloudBugReportSendManager {
  start(draft: CloudBugReportDraft): CloudBugReportSendOperation;
  retry(operationId: string): void;
  file(operationId: string): Blob | undefined;
  discard(operationId: string): void;
  getSnapshot(): readonly CloudBugReportSendOperation[];
  subscribe(listener: () => void): () => void;
}

interface SendRecord {
  readonly note: string;
  prepared: PreparedCloudBugReport | null;
  state: CloudBugReportSendOperation;
}

type AttemptResult =
  | { readonly prepared: PreparedCloudBugReport; readonly result: CloudBugReportResult }
  | { readonly prepared: null };

export function createCloudBugReportSendManager(dependencies: {
  readonly prepare: (draft: CloudBugReportDraft) => Promise<PreparedCloudBugReport>;
  readonly send: (prepared: PreparedCloudBugReport) => Promise<CloudBugReportResult>;
  readonly subscribeSessionEnd: (listener: () => void) => void;
}): CloudBugReportSendManager {
  const records = new Map<string, SendRecord>();
  const listeners = new Set<() => void>();
  let snapshot: readonly CloudBugReportSendOperation[] | null = null;

  function notify(): void {
    snapshot = null;
    for (const listener of listeners) listener();
  }

  function publish(record: SendRecord, state: CloudBugReportSendOperation): void {
    record.state = state;
    notify();
  }

  async function attempt(
    prepared: Promise<PreparedCloudBugReport> | PreparedCloudBugReport,
  ): Promise<AttemptResult> {
    let report: PreparedCloudBugReport;
    try {
      report = await prepared;
    } catch (error) {
      console.warn('[bug-report] the report could not be put together:', error);
      return { prepared: null };
    }
    return { prepared: report, result: await dependencies.send(report) };
  }

  function dispatch(
    record: SendRecord,
    prepared: Promise<PreparedCloudBugReport> | PreparedCloudBugReport,
  ): void {
    const { operationId } = record.state;
    const next = record.state.attempt + 1;
    publish(record, { operationId, attempt: next, status: 'sending' });
    void attempt(prepared).then((outcome) => {
      if (outcome.prepared === null) {
        publish(record, { operationId, attempt: next, status: 'unassembled', note: record.note });
        return;
      }
      const { result } = outcome;
      const { detailedDiagnostics } = outcome.prepared;
      if (result.status === 'sent') {
        record.prepared = null;
        publish(record, {
          operationId,
          attempt: next,
          status: 'sent',
          reference: result.reference,
          detailedDiagnostics,
        });
        return;
      }
      record.prepared = outcome.prepared;
      publish(record, {
        operationId,
        attempt: next,
        status: 'failed',
        reason: result.status,
        detailedDiagnostics,
      });
    });
  }

  dependencies.subscribeSessionEnd(() => {
    if (records.size === 0) return;
    records.clear();
    notify();
  });

  return {
    start(draft) {
      const operationId = crypto.randomUUID();
      const record: SendRecord = {
        note: draft.note,
        prepared: null,
        state: { operationId, attempt: 0, status: 'sending' },
      };
      records.set(operationId, record);
      dispatch(record, dependencies.prepare(draft));
      return record.state;
    },
    retry(operationId) {
      const record = records.get(operationId);
      if (record?.prepared == null || record.state.status !== 'failed') return;
      if (!cloudBugReportFailureRetries(record.state.reason)) return;
      dispatch(record, record.prepared);
    },
    file(operationId) {
      return records.get(operationId)?.prepared?.downloadFile();
    },
    discard(operationId) {
      if (records.get(operationId)?.state.status === 'sending') return;
      if (records.delete(operationId)) notify();
    },
    getSnapshot() {
      snapshot ??= [...records.values()].map((record) => record.state);
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const cloudBugReportSendManager: CloudBugReportSendManager = createCloudBugReportSendManager(
  {
    prepare: (draft) => prepareCloudBugReport(draft, cloudDiagnosticsBridge(window), Date.now()),
    send: (prepared) =>
      sendPreparedCloudBugReport(prepared, (input, init) => window.fetch(input, init)),
    subscribeSessionEnd: (listener) => {
      let ended = hasAccountSessionEnded() || pageAccountChangeNoted();
      subscribeAccountSession(() => {
        const endedNow = hasAccountSessionEnded() || pageAccountChangeNoted();
        if (endedNow && !ended) listener();
        ended = endedNow;
      });
    },
  },
);

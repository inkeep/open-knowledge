import { bugReportConsent } from '@inkeep/openknowledge-core/bug-report-consent';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type {
  CloudBugReportDraft,
  CloudBugReportResult,
  PreparedCloudBugReport,
} from './cloud-bug-report';
import {
  cloudBugReportFailureRetries,
  createCloudBugReportSendManager,
} from './cloud-bug-report-send';

const DRAFT: CloudBugReportDraft = {
  note: 'Synthetic note',
  consent: bugReportConsent([], {}),
  screenshot: null,
  images: [],
  recording: null,
  email: null,
  document: null,
  detailedDiagnostics: null,
};

function harness(...results: CloudBugReportResult[]) {
  const prepared: CloudBugReportDraft[] = [];
  const sent: PreparedCloudBugReport[] = [];
  const pending: Array<(result: CloudBugReportResult) => void> = [];
  const sessionEnds: Array<() => void> = [];
  let unassembled = false;
  const manager = createCloudBugReportSendManager({
    prepare: async (draft) => {
      prepared.push(draft);
      if (unassembled) throw new DOMException('Invalid character', 'InvalidCharacterError');
      const count = prepared.length;
      return {
        body: new FormData(),
        timeoutMs: 1_000,
        detailedDiagnostics: 'included',
        downloadFile: () => new Blob([`file ${count}`]),
      };
    },
    subscribeSessionEnd: (listener) => {
      sessionEnds.push(listener);
    },
    send: (report) => {
      sent.push(report);
      const next = results.shift();
      if (next !== undefined) return Promise.resolve(next);
      return new Promise((resolve) => pending.push(resolve));
    },
  });
  return {
    manager,
    prepared,
    sent,
    pending,
    endSession: () => {
      for (const listener of sessionEnds) listener();
    },
    failToAssemble: () => {
      unassembled = true;
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

async function settled(manager: ReturnType<typeof harness>['manager']) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  return manager.getSnapshot();
}

describe('sending a Cloud report in the background', () => {
  test('a send in flight reads as sending, then as sent with its reference', async () => {
    const { manager, pending } = harness();
    const started = manager.start(DRAFT);

    expect(manager.getSnapshot()).toEqual([started]);
    expect(started.status).toBe('sending');
    await settled(manager);
    pending[0]?.({ status: 'sent', reference: 'PRD-0000' });

    expect(await settled(manager)).toEqual([
      {
        operationId: started.operationId,
        attempt: 1,
        status: 'sent',
        reference: 'PRD-0000',
        detailedDiagnostics: 'included',
      },
    ]);
    expect(manager.file(started.operationId)).toBeUndefined();
  });

  test('a retry sends the report prepared at Send, never a fresh one', async () => {
    const { manager, prepared, sent } = harness(
      { status: 'busy' },
      { status: 'sent', reference: 'PRD-1' },
    );
    const { operationId } = manager.start(DRAFT);

    expect((await settled(manager))[0]).toMatchObject({ status: 'failed', reason: 'busy' });
    manager.retry(operationId);

    expect((await settled(manager))[0]).toMatchObject({ status: 'sent', attempt: 2 });
    expect(prepared).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
  });

  test('the download is the file prepared at Send', async () => {
    const { manager } = harness({ status: 'failed' });
    const { operationId } = manager.start(DRAFT);
    await settled(manager);

    expect(await manager.file(operationId)?.text()).toBe('file 1');
  });

  test('a report refused as too large is not retried', async () => {
    const { manager, sent } = harness({ status: 'too-large' });
    const { operationId } = manager.start(DRAFT);

    expect((await settled(manager))[0]).toMatchObject({ status: 'failed', reason: 'too-large' });
    manager.retry(operationId);

    expect(sent).toHaveLength(1);
  });

  test('a report that may already be filed is not sent again, and its file stays downloadable', async () => {
    const { manager, sent } = harness({ status: 'unconfirmed' });
    const { operationId } = manager.start(DRAFT);

    expect((await settled(manager))[0]).toMatchObject({ status: 'failed', reason: 'unconfirmed' });
    manager.retry(operationId);
    await settled(manager);

    expect(sent).toHaveLength(1);
    expect(await manager.file(operationId)?.text()).toBe('file 1');
  });

  test('a retry is ignored while a send is still in flight', async () => {
    const { manager, sent } = harness();
    const { operationId } = manager.start(DRAFT);
    await settled(manager);

    manager.retry(operationId);

    expect(sent).toHaveLength(1);
  });

  test('a dismissed failure lets go of its report', async () => {
    const { manager } = harness({ status: 'failed' });
    const { operationId } = manager.start(DRAFT);
    await settled(manager);

    manager.discard(operationId);

    expect(manager.getSnapshot()).toEqual([]);
    expect(manager.file(operationId)).toBeUndefined();
  });

  test('a report that cannot be put together offers neither a retry nor a download, and keeps its note', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { manager, sent, failToAssemble } = harness();
    failToAssemble();
    const { operationId } = manager.start(DRAFT);

    expect((await settled(manager))[0]).toEqual({
      operationId,
      attempt: 1,
      status: 'unassembled',
      note: 'Synthetic note',
    });
    manager.retry(operationId);
    expect(sent).toHaveLength(0);
    expect(manager.file(operationId)).toBeUndefined();
  });

  test('the end of the account session lets go of every report, and a send still in flight stays gone', async () => {
    const { manager, pending, endSession } = harness({ status: 'failed' });
    manager.start(DRAFT);
    await settled(manager);
    manager.start(DRAFT);
    await settled(manager);

    endSession();
    expect(manager.getSnapshot()).toEqual([]);
    pending[0]?.({ status: 'failed' });

    expect(await settled(manager)).toEqual([]);
  });

  test('only a busy or failed report is offered a retry', () => {
    expect(cloudBugReportFailureRetries('busy')).toBe(true);
    expect(cloudBugReportFailureRetries('failed')).toBe(true);
    expect(cloudBugReportFailureRetries('too-large')).toBe(false);
    expect(cloudBugReportFailureRetries('unconfirmed')).toBe(false);
  });
});

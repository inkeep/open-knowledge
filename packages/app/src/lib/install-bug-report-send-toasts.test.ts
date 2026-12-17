import type { OkBugReportSendResult } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import {
  type BugReportSendBridge,
  type BugReportSendRequest,
  createBugReportSendManager,
} from '@/lib/bug-report-send-manager';
import { toast, toastId } from '@/lib/toast';

const ZIP_PATH = '/Users/x/Library/ok/reports/ok-report-2026-08-18-120000.zip';
const OPERATION_ID = 'ok-report-2026-08-18-120000.zip';
const OTHER_ZIP_PATH = '/Users/x/Library/ok/reports/ok-report-2026-08-18-130000.zip';
const OTHER_OPERATION_ID = 'ok-report-2026-08-18-130000.zip';

let show: MockInstance<typeof toast.show>;

function mintedIds(): unknown[] {
  return show.mock.calls.map(([notice]) => notice.id);
}

function createDeferredBridge() {
  const resolvers: ((result: OkBugReportSendResult) => void)[] = [];
  const calls: unknown[] = [];
  const bridge: BugReportSendBridge = {
    send(sendRequest) {
      calls.push(sendRequest);
      return new Promise<OkBugReportSendResult>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
  return {
    bridge,
    calls,
    async settle(result: OkBugReportSendResult, index = resolvers.length - 1) {
      resolvers[index]?.(result);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

function request(zipPath = ZIP_PATH): BugReportSendRequest {
  return {
    kind: 'created-report',
    report: {
      zipPath,
      zipSizeBytes: 2_048,
      summary: {
        level: 'full',
        systemWide: false,
        projectSlug: 'open-knowledge',
        logSelection: 'matched',
        files: ['logs/app.log'],
        redactions: [],
        redactedLineCount: 0,
        generatedAt: '2026-08-18T12:00:00.000Z',
      },
    },
    note: 'the editor froze',
    includeScreenshot: true,
  };
}

async function setup() {
  const { installBugReportSendToasts } = await import('./install-bug-report-send-toasts');
  const deferred = createDeferredBridge();
  const manager = createBugReportSendManager(() => deferred.bridge);
  const uninstall = installBugReportSendToasts({ manager });
  return { ...deferred, manager, uninstall };
}

describe('installBugReportSendToasts', () => {
  beforeEach(() => {
    show = vi.spyOn(toast, 'show');
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    show.mockRestore();
    toast.clearAll();
  });

  test('a started send mints one toast keyed by its operation id', async () => {
    const { manager, uninstall } = await setup();

    manager.startBugReportSend(request());

    expect(show).toHaveBeenCalledTimes(1);
    expect(mintedIds()).toEqual([toastId(OPERATION_ID)]);
    uninstall();
  });

  test('progress ticks re-render the body in place rather than minting again', async () => {
    const { manager, uninstall } = await setup();
    manager.startBugReportSend(request());

    await vi.advanceTimersByTimeAsync(2_000);

    expect(manager.get(OPERATION_ID)?.status).toBe('sending');
    expect(show).toHaveBeenCalledTimes(1);
    uninstall();
  });

  test('an outcome replaces the sending notice at the same id', async () => {
    const { manager, settle, uninstall } = await setup();
    manager.startBugReportSend(request());

    await settle({ ok: true, reference: 'OK-1234' });

    expect(manager.get(OPERATION_ID)?.status).toBe('sent');
    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OPERATION_ID)]);
    uninstall();
  });

  test('a successful send auto-dismisses while a failure holds until dismissed', async () => {
    const { manager, settle, uninstall } = await setup();

    manager.startBugReportSend(request());
    expect(show.mock.calls[0]?.[0].lifetime).toEqual({ kind: 'until-closed' });
    await settle({ ok: true, reference: 'OK-1234' });
    expect(show.mock.calls[1]?.[0].lifetime).toEqual({ kind: 'timed', ms: 8000 });

    manager.startBugReportSend(request(OTHER_ZIP_PATH));
    await settle({
      ok: false,
      reason: 'send-failed',
      fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=failed' },
    });

    expect(mintedIds()).toEqual([
      toastId(OPERATION_ID),
      toastId(OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
    ]);
    expect(show.mock.calls[3]?.[0].lifetime).toEqual({ kind: 'until-closed' });
    uninstall();
  });

  test('retrying a send already in flight shows its toast again at the same id', async () => {
    const { calls, manager, uninstall } = await setup();
    manager.startBugReportSend(request());

    manager.startBugReportSend(request());

    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OPERATION_ID)]);
    expect(calls).toHaveLength(1);
    uninstall();
  });

  test('each outcome shows the typed toast for its severity', async () => {
    const { manager, settle, uninstall } = await setup();
    const outcomes: OkBugReportSendResult[] = [
      { ok: true, reference: 'OK-1234' },
      { ok: false, reason: 'email-draft', fallback: { mailtoUrl: 'mailto:a' } },
      { ok: false, reason: 'send-failed', fallback: { mailtoUrl: 'mailto:b' } },
      { ok: false, reason: 'send-in-flight', fallback: { mailtoUrl: 'mailto:c' } },
    ];

    for (const outcome of outcomes) {
      manager.startBugReportSend(request());
      await settle(outcome);
    }

    expect(show.mock.calls.map(([notice]) => notice.tone)).toEqual([
      'info',
      'success',
      'info',
      'info',
      'info',
      'error',
      'info',
      'info',
    ]);
    uninstall();
  });

  test('a transport that throws replaces the endless in-flight toast', async () => {
    const { installBugReportSendToasts } = await import('./install-bug-report-send-toasts');
    const throwing: BugReportSendBridge = {
      send() {
        throw new Error('IPC channel closed');
      },
    };
    const manager = createBugReportSendManager(() => throwing);
    const uninstall = installBugReportSendToasts({ manager });

    manager.startBugReportSend(request());
    await vi.advanceTimersByTimeAsync(0);

    expect(show.mock.calls[0]?.[0].lifetime).toEqual({ kind: 'until-closed' });
    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OPERATION_ID)]);
    expect(manager.get(OPERATION_ID)?.status).not.toBe('sending');
    uninstall();
  });

  test('a cross-window refusal auto-dismisses instead of holding on screen', async () => {
    const { manager, settle, uninstall } = await setup();
    manager.startBugReportSend(request());
    await settle({
      ok: false,
      reason: 'send-in-flight',
      fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=inflight' },
    });

    expect(show.mock.calls[1]?.[0].lifetime).toEqual({ kind: 'timed', ms: 8000 });
    uninstall();
  });

  test('an email draft holds on screen the way a failure does', async () => {
    const { manager, settle, uninstall } = await setup();
    manager.startBugReportSend(request());
    await settle({
      ok: false,
      reason: 'email-draft',
      fallback: { mailtoUrl: 'mailto:support@openknowledge.com?subject=draft' },
    });

    expect(show.mock.calls[1]?.[0].lifetime).toEqual({ kind: 'until-closed' });
    uninstall();
  });

  test('a second report gets its own toast without replacing the first', async () => {
    const { manager, settle, uninstall } = await setup();
    manager.startBugReportSend(request());
    manager.startBugReportSend(request(OTHER_ZIP_PATH));

    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OTHER_OPERATION_ID)]);

    await settle({ ok: true, reference: 'OK-5678' }, 1);

    expect(manager.get(OPERATION_ID)?.status).toBe('sending');
    expect(manager.get(OTHER_OPERATION_ID)?.status).toBe('sent');
    expect(mintedIds()).toEqual([
      toastId(OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
    ]);
    uninstall();
  });
});

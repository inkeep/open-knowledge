import type { OkUpdateRelaunchFailedInfo } from '@inkeep/openknowledge-core/desktop-bridge';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  addSchemaIncompatibilityNotice,
  appendErrorDetail,
  attachUpdateSubscribers,
  installFailedBody,
  pickActiveNotice,
  toastABody,
  toastBBody,
  toastEBody,
  type UpdateNotice,
  updateNoticeText,
} from './UpdateNotices.shared';

function bodyText(notice: UpdateNotice | undefined | null) {
  return notice && updateNoticeText(notice, (message) => t(message));
}

function labelText(label: MessageDescriptor | undefined) {
  return label && t(label);
}

type UpdateDownloadedCb = (info: { version: string | null }) => void;
type RelaunchingCb = (info: { version: string }) => void;
type FetchingLatestCb = (info: { version: string }) => void;
type RelaunchFailedCb = (info: OkUpdateRelaunchFailedInfo) => void;
type WhatsNewCb = (info: { version: string; releaseUrl: string }) => void;
type WhatsNewDismissedCb = (info: { version: string }) => void;
type StuckHintCb = (info: { downloadUrl: string }) => void;
type ManualCheckCb = (info: { phase: 'started' | 'settled' }) => void;

interface FakeBridge {
  onUpdateDownloaded: ReturnType<typeof vi.fn>;
  onUpdateRelaunching: ReturnType<typeof vi.fn>;
  onUpdateFetchingLatest: ReturnType<typeof vi.fn>;
  onUpdateRelaunchFailed: ReturnType<typeof vi.fn>;
  onWhatsNew: ReturnType<typeof vi.fn>;
  onWhatsNewDismissed: ReturnType<typeof vi.fn>;
  onUpdateStuckHint: ReturnType<typeof vi.fn>;
  onUpdateManualCheck: ReturnType<typeof vi.fn>;
  onUpdateDownloadProgress: ReturnType<typeof vi.fn>;
  appVersion: string;
  update: {
    relaunchNow: ReturnType<typeof vi.fn>;
    checkNow: ReturnType<typeof vi.fn>;
    dismissWhatsNew: ReturnType<typeof vi.fn>;
    dismissDownloaded: ReturnType<typeof vi.fn>;
  };
  state: {
    query: ReturnType<typeof vi.fn>;
    resetIncompatible: ReturnType<typeof vi.fn>;
  };
  _downloaded?: UpdateDownloadedCb;
  _relaunching?: RelaunchingCb;
  _fetchingLatest?: FetchingLatestCb;
  _relaunchFailed?: RelaunchFailedCb;
  _whatsNew?: WhatsNewCb;
  _whatsNewDismissed?: WhatsNewDismissedCb;
  _stuckHint?: StuckHintCb;
  _manualCheck?: ManualCheckCb;
  _downloadProgress?: (info: { version: string; percent: number }) => void;
  _downloadedUnsub: ReturnType<typeof vi.fn>;
  _relaunchingUnsub: ReturnType<typeof vi.fn>;
  _fetchingLatestUnsub: ReturnType<typeof vi.fn>;
  _relaunchFailedUnsub: ReturnType<typeof vi.fn>;
  _whatsNewUnsub: ReturnType<typeof vi.fn>;
  _whatsNewDismissedUnsub: ReturnType<typeof vi.fn>;
  _stuckHintUnsub: ReturnType<typeof vi.fn>;
  _manualCheckUnsub: ReturnType<typeof vi.fn>;
}

function makeFakeBridge(): FakeBridge {
  const b: FakeBridge = {
    _downloadedUnsub: vi.fn(() => {}),
    _relaunchingUnsub: vi.fn(() => {}),
    _fetchingLatestUnsub: vi.fn(() => {}),
    _relaunchFailedUnsub: vi.fn(() => {}),
    _whatsNewUnsub: vi.fn(() => {}),
    _whatsNewDismissedUnsub: vi.fn(() => {}),
    _stuckHintUnsub: vi.fn(() => {}),
    _manualCheckUnsub: vi.fn(() => {}),
    onUpdateDownloaded: vi.fn(() => {}),
    onUpdateRelaunching: vi.fn(() => {}),
    onUpdateFetchingLatest: vi.fn(() => {}),
    onUpdateRelaunchFailed: vi.fn(() => {}),
    onWhatsNew: vi.fn(() => {}),
    onWhatsNewDismissed: vi.fn(() => {}),
    onUpdateStuckHint: vi.fn(() => {}),
    onUpdateManualCheck: vi.fn(() => {}),
    onUpdateDownloadProgress: vi.fn(() => {}),
    appVersion: '0.3.0',
    update: {
      relaunchNow: vi.fn(() => Promise.resolve({ ok: true, status: 'installing' })),
      checkNow: vi.fn(() => Promise.resolve(undefined)),
      dismissWhatsNew: vi.fn(() => Promise.resolve(undefined)),
      dismissDownloaded: vi.fn(() => Promise.resolve(undefined)),
    },
    state: {
      query: vi.fn(() => Promise.resolve({ schemaIncompatibility: null })),
      resetIncompatible: vi.fn(() => Promise.resolve(undefined)),
    },
  };
  b.onUpdateDownloaded = vi.fn((cb: UpdateDownloadedCb) => {
    b._downloaded = cb;
    return b._downloadedUnsub;
  });
  b.onUpdateRelaunching = vi.fn((cb: RelaunchingCb) => {
    b._relaunching = cb;
    return b._relaunchingUnsub;
  });
  b.onUpdateFetchingLatest = vi.fn((cb: FetchingLatestCb) => {
    b._fetchingLatest = cb;
    return b._fetchingLatestUnsub;
  });
  b.onUpdateDownloadProgress = vi.fn((cb: (info: { version: string; percent: number }) => void) => {
    b._downloadProgress = cb;
    return () => {};
  });
  b.onUpdateRelaunchFailed = vi.fn((cb: RelaunchFailedCb) => {
    b._relaunchFailed = cb;
    return b._relaunchFailedUnsub;
  });
  b.onWhatsNew = vi.fn((cb: WhatsNewCb) => {
    b._whatsNew = cb;
    return b._whatsNewUnsub;
  });
  b.onWhatsNewDismissed = vi.fn((cb: WhatsNewDismissedCb) => {
    b._whatsNewDismissed = cb;
    return b._whatsNewDismissedUnsub;
  });
  b.onUpdateStuckHint = vi.fn((cb: StuckHintCb) => {
    b._stuckHint = cb;
    return b._stuckHintUnsub;
  });
  b.onUpdateManualCheck = vi.fn((cb: ManualCheckCb) => {
    b._manualCheck = cb;
    return b._manualCheckUnsub;
  });
  return b;
}

function castBridge(fake: FakeBridge): OkDesktopBridge {
  return fake as unknown as OkDesktopBridge;
}

describe('Cloud update recovery notices', () => {
  test('a refused relaunch remains retryable without recommending a manual restart', async () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      bridge.update.relaunchNow.mockResolvedValueOnce({
        ok: false,
        reason: 'cloud-recovery-held',
      });
      notices.get('update-downloaded')?.action?.onClick?.();
      await vi.waitFor(() =>
        expect(bodyText(notices.get('relaunch-error-0.3.2'))).toContain('unsaved edits'),
      );
      const held = notices.get('relaunch-error-0.3.2');
      expect(bodyText(held)).not.toContain('restart manually');
      expect(bodyText(held)).toContain('Keep the background process running');
      expect(labelText(held?.action?.label)).toBe('Try again');
      expect(notices.get('update-downloaded')?.dismissible).not.toBe(false);
      held?.action?.onClick?.();
      await vi.waitFor(() => expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(false));
    } finally {
      detach();
    }
  });

  test.each(['result', 'event'] as const)(
    'a relaunch held by an unreadable settings file says why by its %s and keeps the card',
    async (route) => {
      const bridge = makeFakeBridge();
      const notices = new Map<string, UpdateNotice>();
      const detach = attachUpdateSubscribers(
        castBridge(bridge),
        (notice) => notices.set(notice.id, notice),
        (id) => notices.delete(id),
      );
      const refusal = { ok: false, reason: 'settings-unreadable' };
      const held = Promise.withResolvers<unknown>();
      try {
        bridge._downloaded?.({ version: '0.3.2' });
        bridge.update.relaunchNow.mockReturnValueOnce(
          route === 'event' ? held.promise : Promise.resolve(refusal),
        );
        notices.get('update-downloaded')?.action?.onClick?.();
        if (route === 'event') {
          expect(bridge.update.relaunchNow).toHaveBeenCalledOnce();
          expect(notices.get('update-downloaded')).toMatchObject({
            body: msg`Relaunching to update…`,
          });
          bridge._relaunchFailed?.({ version: '0.3.2', reason: 'settings-unreadable' });
        }
        await vi.waitFor(() =>
          expect(bodyText(notices.get('relaunch-error-0.3.2'))).toBe(
            "Automatic updates are paused until this device's settings file can be read.",
          ),
        );
        expect(labelText(notices.get('relaunch-error-0.3.2')?.action?.label)).toBe('Try again');
        expect(notices.get('update-downloaded')).toMatchObject({
          body: toastABody('0.3.2'),
          action: { label: msg`Relaunch` },
        });
      } finally {
        held.resolve(refusal);
        detach();
      }
    },
  );

  test('an incomplete drain event uses a stable explanation and omits raw error detail', () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(castBridge(bridge), (notice) =>
      notices.set(notice.id, notice),
    );
    try {
      bridge._relaunchFailed?.({
        version: '0.3.2',
        reason: 'cloud-drain-incomplete',
        message: 'SYNTHETIC-PRIVATE /private/update',
      });
      const notice = notices.get('relaunch-error-0.3.2');
      expect(bodyText(notice)).toContain("The update hasn't started");
      expect(bodyText(notice)).not.toContain('SYNTHETIC-PRIVATE');
      expect(bodyText(notice)).not.toContain('restart manually');
      expect(labelText(notice?.action?.label)).toBe('Try again');
    } finally {
      detach();
    }
  });
});

describe('copy helpers (minimal-wording revision)', () => {
  test('toastABody formats the version-specific pending-install string', () => {
    expect(t(toastABody('0.1.1'))).toBe('Version 0.1.1 is ready');
    expect(t(toastABody('2.0.0-beta.1'))).toBe('Version 2.0.0-beta.1 is ready');
  });

  test('toastBBody formats the "Updated to version <X>" string', () => {
    expect(t(toastBBody('0.1.1'))).toBe('Updated to version 0.1.1');
    expect(t(toastBBody('2.0.0-beta.1'))).toBe('Updated to version 2.0.0-beta.1');
  });

  test('toastEBody interpolates the running build version into the refuse-downgrade body', () => {
    expect(t(toastEBody('0.3.0'))).toBe(
      'Your settings and recent brains were saved by a newer build than this one (v0.3.0). Reset to defaults to continue.',
    );
    expect(t(toastEBody('0.4.0-beta.3'))).toBe(
      'Your settings and recent brains were saved by a newer build than this one (v0.4.0-beta.3). Reset to defaults to continue.',
    );
  });
});

describe('appendErrorDetail', () => {
  test('Error with non-empty message → "{base}: {message}"', () => {
    const result = appendErrorDetail(msg`Reset failed`, new Error('disk full'));
    expect(updateNoticeText(result, (message) => t(message))).toBe('Reset failed: disk full');
  });

  test('Error with empty message → base only (no trailing colon)', () => {
    const result = appendErrorDetail(msg`Reset failed`, new Error(''));
    expect(updateNoticeText(result, (message) => t(message))).toBe('Reset failed');
  });

  test('non-Error rejection (string) → base only', () => {
    const result = appendErrorDetail(msg`Reset failed`, 'string-throw');
    expect(updateNoticeText(result, (message) => t(message))).toBe('Reset failed');
  });

  test('undefined rejection → base only', () => {
    const result = appendErrorDetail(msg`Reset failed`, undefined);
    expect(updateNoticeText(result, (message) => t(message))).toBe('Reset failed');
  });
});

describe('attachUpdateSubscribers — registration', () => {
  test('subscribes to all nine update channels on the bridge', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    expect(bridge.onUpdateDownloaded).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateRelaunching).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateFetchingLatest).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateRelaunchFailed).toHaveBeenCalledTimes(1);
    expect(bridge.onWhatsNew).toHaveBeenCalledTimes(1);
    expect(bridge.onWhatsNewDismissed).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateStuckHint).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateManualCheck).toHaveBeenCalledTimes(1);
    expect(bridge.onUpdateDownloadProgress).toHaveBeenCalledTimes(1);
  });

  test('returns a single unsubscribe closure that detaches all eight listeners', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice);
    unsubscribe();
    expect(bridge._downloadedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchingUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._fetchingLatestUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchFailedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewDismissedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._stuckHintUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._manualCheckUnsub).toHaveBeenCalledTimes(1);
  });
});

describe('Notice F — ok:update:manual-check', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('repeated started events reuse the notice id and replace the pending expiry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'started' });
      expect(addNotice).toHaveBeenCalledTimes(2);
      expect(addNotice.mock.calls.map(([notice]) => notice.id)).toEqual([
        'update-checking',
        'update-checking',
      ]);
      expect(dismissNotice).not.toHaveBeenCalled();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[update-notice] manual check notice expired without settled',
        { ms: 15 },
      );
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });

  test('unsubscribe clears the manual-check expiry timer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), () => {}, dismissNotice, 15);
    try {
      bridge._manualCheck?.({ phase: 'started' });
      unsubscribe();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });

  test('started adds the fixed update-checking notice with translated copy and no action', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._manualCheck?.({ phase: 'started' });

    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.id).toBe('update-checking');
    expect(bodyText(notice)).toBe('Checking for updates…');
    expect(notice.action).toBeUndefined();
    expect(notice.priority).toBe(4);
    unsubscribe();
  });

  test('settled dismisses the update-checking notice', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);

    bridge._manualCheck?.({ phase: 'started' });
    bridge._manualCheck?.({ phase: 'settled' });

    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith('update-checking');
  });

  test('the safety timer warns and dismisses the notice without settled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    try {
      bridge._manualCheck?.({ phase: 'started' });
      expect(dismissNotice).not.toHaveBeenCalled();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        '[update-notice] manual check notice expired without settled',
        { ms: 15 },
      );
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });

  test('settled clears the safety timer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'settled' });
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      dismissNotice.mockClear();
      vi.advanceTimersByTime(45);
      expect(dismissNotice).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      warn.mockRestore();
    }
  });
});

describe('Notice A cross-window relaunch — ok:update:relaunching', () => {
  test('swaps the update-downloaded card to the button-less in-progress card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._relaunching?.({ version: '0.1.1' });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const inProgress = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(inProgress.id).toBe('update-downloaded');
    expect(bodyText(inProgress)).toBe('Relaunching to update…');
    expect(inProgress.action).toBeUndefined();
    expect(inProgress.priority).toBe(3);
    expect(inProgress.dismissible).toBe(false);
  });

  test('onUpdateFetchingLatest → the fetching card, same id and shape as relaunching', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._fetchingLatest?.({ version: '0.1.1' });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const fetching = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(fetching.id).toBe('update-downloaded');
    expect(bodyText(fetching)).toBe('Getting the latest version…');
    expect(fetching.action).toBeUndefined();
    expect(fetching.priority).toBe(3);
    expect(fetching.dismissible).toBe(false);
  });

  test('the fetching card is worded apart from the relaunching one', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunching?.({ version: '0.1.1' });
    expect(bodyText(addNotice.mock.calls[0]?.[0])).not.toBe(bodyText(addNotice.mock.calls[1]?.[0]));
  });

  test('the fetching card gives way to the relaunching card in place', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunching?.({ version: '0.1.1' });

    const [first, second] = addNotice.mock.calls.map((c) => c[0] as UpdateNotice);
    expect(first?.id).toBe(second?.id);
    expect(bodyText(first)).toBe('Getting the latest version…');
    expect(bodyText(second)).toBe('Relaunching to update…');
  });

  test('does NOT invoke relaunchNow — it is the echo, not the trigger (no loop)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunching?.({ version: '0.1.1' });
    expect(bridge.update.relaunchNow).not.toHaveBeenCalled();
  });

  test('relaunch-failed with dismissPending clears the stuck fetching card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    attachUpdateSubscribers(castBridge(bridge), addNotice, (id: string) => {
      dismissed.push(id);
    });

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      message: 'the update timed out',
      dismissPending: true,
    });

    expect(dismissed).toContain('update-downloaded');
    const error = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(error.id).toBe('relaunch-error-0.1.1');
    expect(error.variant).toBe('error');
    expect(bodyText(error)).toBe(`Relaunch failed — please restart manually: the update timed out`);
  });

  test('no-longer-pending says the update is not ready and offers a check, not a manual restart', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    attachUpdateSubscribers(castBridge(bridge), addNotice, (id: string) => {
      dismissed.push(id);
    });

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      reason: 'no-longer-pending',
      dismissPending: true,
    });

    expect(dismissed).toContain('update-downloaded');
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.id).toBe('update-no-longer-pending');
    expect(bodyText(notice)).toBe('This update is no longer ready to install.');
    expect(bodyText(notice)).not.toContain('Relaunch failed — please restart manually');
    expect(notice.variant).toBeUndefined();
    expect(notice.priority).toBe(1);
    expect(labelText(notice.action?.label)).toBe('Check for updates');
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('the no-longer-pending notice id does not depend on the version, even an empty one', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    bridge._relaunchFailed?.({
      version: '0.1.1',
      reason: 'no-longer-pending',
      dismissPending: true,
    });

    expect(addNotice.mock.calls.map(([n]) => n.id)).toEqual([
      'update-no-longer-pending',
      'update-no-longer-pending',
    ]);
  });

  test('Check for updates dismisses the notice and starts a check', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    dismissNotice.mockClear();

    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-no-longer-pending');
    expect(bridge.update.checkNow).toHaveBeenCalledTimes(1);
    expect(bridge.update.relaunchNow).not.toHaveBeenCalled();
  });

  test('a rejected check from the no-longer-pending notice is logged, not thrown', async () => {
    const bridge = makeFakeBridge();
    const failure = new Error('updater offline');
    bridge.update.checkNow = vi.fn(() => Promise.reject(failure));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });

    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(warn).toHaveBeenCalledWith(
      '[update-notice] check-for-updates from no-longer-pending rejected',
      failure,
    );
    warn.mockRestore();
  });

  test('a newly downloaded build clears a stale no-longer-pending notice so the card can show', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._relaunchFailed?.({ version: '', reason: 'no-longer-pending', dismissPending: true });
    dismissNotice.mockClear();

    bridge._downloaded?.({ version: '0.1.2' });

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-no-longer-pending');
    const card = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(card.id).toBe('update-downloaded');
  });

  test('an ordinary relaunch-failed preserves the announced ready banner', () => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );

    bridge._downloaded?.({ version: '0.1.1' });
    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });
    notices.delete('relaunch-error-0.1.1');
    expect(pickActiveNotice([...notices.values()])).toMatchObject({
      body: toastABody('0.1.1'),
      action: { label: msg`Relaunch` },
    });
  });

  test('onUpdateRelaunchFailed → error notice with detail, same id as the rejection path', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(bodyText(errorNotice)).toBe(
      `Relaunch failed — please restart manually: App Still Running Error`,
    );
    expect(errorNotice.variant).toBe('error');
    expect(errorNotice.priority).toBe(1);
    expect(errorNotice.action).toBeUndefined();
  });

  test('onUpdateRelaunchFailed without message → canonical body, no trailing colon', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '0.1.1' });
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(bodyText(errorNotice)).toBe('Relaunch failed — please restart manually');
  });

  test('boot-detected failed install (downloadUrl present) → richer two-action card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({
      version: '0.16.0-beta.3',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.id).toBe('install-failed-0.16.0-beta.3');
    expect(bodyText(notice)).toBe(t(installFailedBody('0.16.0-beta.3')));
    expect(notice.variant).toBe('error');
    expect(labelText(notice.action?.label)).toBe('Try again');
    expect(labelText(notice.secondaryAction?.label)).toBe('Download');
  });

  test('the failed-install card says which version the person is still on', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({
      version: '0.16.0',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.description && t(notice.description)).toBe("You're still on 0.3.0.");
  });

  test('failed-install Retry invokes relaunchNow; Download manually offers the installer URL', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const url = 'https://github.com/inkeep/openknowledge/releases';
    bridge._relaunchFailed?.({ version: '0.16.0-beta.3', downloadUrl: url });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
    expect(notice.secondaryAction).toMatchObject({ kind: 'external', href: url });
  });

  test('relaunch-failed WITHOUT downloadUrl keeps the plain error notice (no actions)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '0.16.0-beta.3' });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.id).toBe('relaunch-error-0.16.0-beta.3');
    expect(notice.action).toBeUndefined();
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('a downloaded re-broadcast after a failed relaunch replaces the stuck in-progress card in place', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunching?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.1' });
    const reArmed = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(reArmed.id).toBe('update-downloaded');
    expect(bodyText(reArmed)).toBe(t(toastABody('0.1.1')));
    expect(labelText(reArmed.action?.label)).toBe('Relaunch');
    expect(reArmed.dismissible).toBeUndefined();
  });
});

describe('Notice A — ok:update:downloaded', () => {
  test('emits notice with canonical copy + relaunch action on dispatch', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._downloaded?.({ version: '0.1.1' });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const [notice] = addNotice.mock.calls[0] as [UpdateNotice];
    expect(bodyText(notice)).toBe(t(toastABody('0.1.1')));
    expect(notice.id).toBe('update-downloaded');
    expect(labelText(notice.action?.label)).toBe('Relaunch');
    expect(notice.variant).toBeUndefined();
    expect(notice.priority).toBe(5);
    expect(notice.dismissible).toBeUndefined();
  });

  test("offers the release notes as What's new, opened without closing the card", () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '1.8.0' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(labelText(notice.secondaryAction?.label)).toBe("What's new");
    expect(notice.secondaryAction).toMatchObject({
      kind: 'external',
      href: 'https://github.com/inkeep/openknowledge/releases/tag/v1.8.0',
      keepOpen: true,
    });
  });

  test("leaves out What's new for a Cloud build, whose public release lists no changes", () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.90.0-cloud.29240' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(labelText(notice.action?.label)).toBe('Relaunch');
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('action onClick invokes bridge.update.relaunchNow', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
  });

  test('action onClick synchronously swaps Toast A in-place to a button-less, non-dismissible in-progress card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const armed = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    armed.action?.onClick?.();
    const inProgress = addNotice.mock.calls[1]?.[0] as UpdateNotice;
    expect(inProgress.id).toBe('update-downloaded');
    expect(bodyText(inProgress)).toBe('Relaunching to update…');
    expect(inProgress.action).toBeUndefined();
    expect(inProgress.priority).toBe(3);
    expect(inProgress.dismissible).toBe(false);
  });

  test('relaunchNow rejection → stable retryable error + armed card restored for retry', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const noticeA = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    noticeA.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(addNotice).toHaveBeenCalledTimes(4);
    const reArmed = addNotice.mock.calls[2]?.[0] as UpdateNotice;
    expect(reArmed.id).toBe('update-downloaded');
    expect(bodyText(reArmed)).toBe(t(toastABody('0.1.1')));
    expect(labelText(reArmed.action?.label)).toBe('Relaunch');
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(bodyText(errorNotice)).toBe("Couldn't start the update. Try again.");
    expect(bodyText(errorNotice)).not.toContain('quitAndInstall failed');
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(errorNotice.variant).toBe('error');
    expect(labelText(errorNotice.action?.label)).toBe('Try again');
    expect(errorNotice.priority).toBe(1);
  });

  test('relaunchNow non-Error rejection (string throw) → error notice without trailing colon', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject('not-an-error'));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const noticeA = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    noticeA.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(bodyText(errorNotice)).toBe("Couldn't start the update. Try again.");
  });

  test('relaunchNow success → no error notice (armed card + in-progress swap only)', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
    expect(addNotice).toHaveBeenCalledTimes(2);
    const variants = addNotice.mock.calls.map((c) => (c[0] as UpdateNotice).variant);
    expect(variants).not.toContain('error');
  });

  test('relaunchNow success → dismissNotice fires with the Toast A id (dev-mode feedback)', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    dismissNotice.mockClear();
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice.mock.calls.filter(([id]) => id === 'update-downloaded')).toHaveLength(1);
    expect(dismissNotice).toHaveBeenCalledWith('update-downloaded');
  });

  test('relaunchNow rejection clears progress before restoring the ready card', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    dismissNotice.mockClear();
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice).toHaveBeenCalledWith('update-downloaded');
    expect(addNotice.mock.calls[2]?.[0]).toMatchObject({
      id: 'update-downloaded',
      body: toastABody('0.1.1'),
      action: expect.any(Object),
    });
    expect(addNotice).toHaveBeenCalledTimes(4);
  });

  test('a newer download supersedes the prior notice in place — single stable id, body advances to the latest version', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.2' });
    const calls = addNotice.mock.calls.map((c) => c[0] as UpdateNotice);
    expect(calls.map((n) => n.id)).toEqual(['update-downloaded', 'update-downloaded']);
    expect(bodyText(calls[1])).toBe(t(toastABody('0.1.2')));
  });

  test('error notice after supersession carries latest version (closure freshness)', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.2' });
    const latest = addNotice.mock.calls[1]?.[0] as UpdateNotice;
    latest.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('relaunch-error-0.1.2');
  });

  test('same version dispatched twice keeps the same id (in-place dedup at the store)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.1' });
    const ids = addNotice.mock.calls.map((c) => (c[0] as UpdateNotice).id);
    expect(ids).toEqual(['update-downloaded', 'update-downloaded']);
  });
});

describe('Notice B — ok:update:whats-new', () => {
  test('emits notice with version-specific copy + release URL action', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const releaseUrl = 'https://github.com/inkeep/openknowledge/releases/tag/v0.3.1';
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(bodyText(notice)).toBe('Updated to version 0.3.1');
    expect(notice.id).toBe('whats-new-0.3.1');
    expect(labelText(notice.action?.label)).toBe("What's new");
    expect(notice.action).toMatchObject({ kind: 'external', href: releaseUrl });
    expect(notice.variant).toBe('success');
    expect(notice.priority).toBe(6);
  });

  test('dismissing the notice (X) notifies main so every window can clear', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl: 'https://example.com/r' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.onDismiss?.();
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledWith('0.3.1');
  });

  test('onWhatsNewDismissed echo clears the card by id without re-notifying main (no loop)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._whatsNewDismissed?.({ version: '0.3.1' });
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-0.3.1');
    expect(bridge.update.dismissWhatsNew).not.toHaveBeenCalled();
  });
});

describe('Notice C — ok:update:stuck-hint', () => {
  test('emits notice with D12 copy + download URL action', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
    bridge._stuckHint?.({ downloadUrl });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(bodyText(notice)).toBe('Updates paused');
    expect(notice.id).toBe('update-stuck-hint');
    expect(labelText(notice.action?.label)).toBe('Download');
    expect(notice.priority).toBe(0);
    expect(notice.action).toMatchObject({ kind: 'external', href: downloadUrl });
  });

  test('stuck-hint uses a fixed id — second dispatch from main hits the list-level dedup', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._stuckHint?.({ downloadUrl: 'https://x/y' });
    bridge._stuckHint?.({ downloadUrl: 'https://x/y' });
    const ids = addNotice.mock.calls.map((c) => (c[0] as UpdateNotice).id);
    expect(ids).toEqual(['update-stuck-hint', 'update-stuck-hint']);
  });
});

describe('Notice E — schema-incompatibility refuse-downgrade', () => {
  const diagnostic = {
    currentBuild: '0.3.0',
    persistedSchemaVersion: 2,
    maxSupported: 1,
  };

  test('emits notice with spec body, a single Reset action, and priority 0', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.id).toBe('schema-incompatibility-2');
    expect(bodyText(notice)).toBe(t(toastEBody('0.3.0')));
    expect(notice.priority).toBe(0);
    expect(labelText(notice.action?.label)).toBe('Reset to defaults');
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('Reset action invokes bridge.state.resetIncompatible', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    expect(bridge.state.resetIncompatible).toHaveBeenCalledTimes(1);
  });

  test('Reset success → dismissNotice fires for the active id', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice, dismissNotice);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick?.();
    await Promise.resolve();
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith('schema-incompatibility-2');
  });

  test('Reset rejection → the same notice stays as an error that keeps its detail and offers Reset again', async () => {
    const bridge = makeFakeBridge();
    bridge.state.resetIncompatible = vi.fn(() => Promise.reject(new Error('disk fail')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice, dismissNotice);
    const initial = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    initial.action?.onClick?.();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice).not.toHaveBeenCalled();
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe(initial.id);
    expect(bodyText(errorNotice)).toBe(`Recovery action failed — please try again: disk fail`);
    expect(errorNotice.variant).toBe('error');
    expect(errorNotice.persistent).toBe(true);
    expect(errorNotice.priority).toBe(0);
    expect(labelText(errorNotice.action?.label)).toBe('Reset to defaults');
    errorNotice.action?.onClick?.();
    expect(bridge.state.resetIncompatible).toHaveBeenCalledTimes(2);
  });

  test('different persistedSchemaVersion produces distinct notice ids', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    addSchemaIncompatibilityNotice(
      castBridge(bridge),
      { ...diagnostic, persistedSchemaVersion: 7 },
      addNotice,
    );
    const ids = addNotice.mock.calls.map((c) => (c[0] as UpdateNotice).id);
    expect(ids).toEqual(['schema-incompatibility-2', 'schema-incompatibility-7']);
  });

  test('repeat call with same diagnostic reuses the same id (list-level dedup)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    const ids = addNotice.mock.calls.map((c) => (c[0] as UpdateNotice).id);
    expect(ids).toEqual(['schema-incompatibility-2', 'schema-incompatibility-2']);
  });
});

describe('pickActiveNotice', () => {
  const a: UpdateNotice = { id: 'a', body: { id: 'A' }, priority: 4 };
  const checking: UpdateNotice = { id: 'update-checking', body: { id: 'Checking' }, priority: 3 };
  const b: UpdateNotice = { id: 'b', body: { id: 'B' }, priority: 5 };
  const c: UpdateNotice = { id: 'c', body: { id: 'C' }, priority: 0 };
  const err: UpdateNotice = { id: 'err', body: { id: 'Err' }, priority: 1, variant: 'error' };

  test('empty list → null', () => {
    expect(pickActiveNotice([])).toBeNull();
  });

  test('single notice → returns it', () => {
    expect(pickActiveNotice([a])).toBe(a);
  });

  test('C > A > B — stuck-hint wins over everything', () => {
    expect(pickActiveNotice([b, a, c])).toBe(c);
  });

  test('A + B coexist → A wins', () => {
    expect(pickActiveNotice([b, a])).toBe(a);
  });

  test('checking outranks the ready card and whats-new but not errors, stuck hint or schema', () => {
    expect(pickActiveNotice([b, checking])).toBe(checking);
    expect(pickActiveNotice([b, checking, a])).toBe(checking);
    expect(pickActiveNotice([b, checking, err])).toBe(err);
    expect(pickActiveNotice([b, checking, c])).toBe(c);
  });

  test('an in-flight manual check shows over the ready card and gives it back when it settles', () => {
    const bridge = makeFakeBridge();
    let notices: UpdateNotice[] = [];
    attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => {
        notices = [...notices.filter((n) => n.id !== notice.id), notice];
      },
      (id) => {
        notices = notices.filter((n) => n.id !== id);
      },
    );

    bridge._downloaded?.({ version: '0.1.1' });
    bridge._manualCheck?.({ phase: 'started' });
    expect(pickActiveNotice(notices)?.id).toBe('update-checking');

    bridge._manualCheck?.({ phase: 'settled' });
    expect(pickActiveNotice(notices)?.id).toBe('update-downloaded');
  });

  test.each(['relaunching', 'fetching-latest'] as const)(
    'a manual check started during a relaunch (%s) keeps the relaunch progress on top',
    (stage) => {
      const bridge = makeFakeBridge();
      let notices: UpdateNotice[] = [];
      attachUpdateSubscribers(
        castBridge(bridge),
        (notice) => {
          notices = [...notices.filter((n) => n.id !== notice.id), notice];
        },
        (id) => {
          notices = notices.filter((n) => n.id !== id);
        },
      );

      bridge._downloaded?.({ version: '0.1.1' });
      if (stage === 'relaunching') bridge._relaunching?.({ version: '0.1.1' });
      else bridge._fetchingLatest?.({ version: '0.1.1' });
      bridge._manualCheck?.({ phase: 'started' });
      expect(bodyText(pickActiveNotice(notices))).toBe(
        stage === 'relaunching' ? 'Relaunching to update…' : 'Getting the latest version…',
      );
    },
  );

  test('relaunch-error (1) wins over A (4) and B (5) but not C (0)', () => {
    expect(pickActiveNotice([a, b, err])).toBe(err);
    expect(pickActiveNotice([a, b, err, c])).toBe(c);
  });
});

describe('unsubscribe semantics', () => {
  test('after unsubscribe, all eight per-channel unsub closures fire', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice);
    unsubscribe();
    expect(bridge._downloadedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchingUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._fetchingLatestUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._relaunchFailedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._whatsNewDismissedUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._stuckHintUnsub).toHaveBeenCalledTimes(1);
    expect(bridge._manualCheckUnsub).toHaveBeenCalledTimes(1);
  });
});

describe('Notice A dismissal and stand-down', () => {
  test('dismissing the ready-to-install card records the dismissal in main', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._downloaded?.({ version: '0.1.1' });
    const card = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    card.onDismiss?.();
    expect(bridge.update.dismissDownloaded).toHaveBeenCalledWith('0.1.1');
  });

  test('a null-version downloaded event retracts the card without arming a new one', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);

    bridge._downloaded?.({ version: null });
    expect(addNotice).not.toHaveBeenCalled();
    expect(dismissNotice).toHaveBeenCalledWith('update-downloaded');
  });
});

test('a postponed update retry shows active progress and ignores retained duplicate activation', async () => {
  const bridge = makeFakeBridge();
  const notices = new Map<string, UpdateNotice>();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
    const retry = notices.get('relaunch-error-0.3.2')?.action?.onClick;
    expect(retry).toBeTypeOf('function');
    retry?.();
    retry?.();
    expect(bridge.update.relaunchNow).toHaveBeenCalledOnce();
    bridge._downloaded?.({ version: '0.3.3' });
    const active = pickActiveNotice([...notices.values()]);
    expect(bodyText(active)).toBe('Relaunching to update…');
    expect(active?.dismissible).toBe(false);
    expect(active?.action).toBeUndefined();
    pending.resolve({ ok: false, reason: 'already-installing' });
    await pending.promise;
    await vi.waitFor(() =>
      expect(bodyText(pickActiveNotice([...notices.values()]))).toBe('Relaunching to update…'),
    );
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    notices.delete('relaunch-error-0.3.3');
    expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['refusal', 'rejection'] as const)(
  'a postponed update retry %s clears progress and stays retryable without private detail',
  async (outcome) => {
    const bridge = makeFakeBridge();
    if (outcome === 'refusal')
      bridge.update.relaunchNow.mockResolvedValue({ ok: false, reason: 'cloud-drain-incomplete' });
    else
      bridge.update.relaunchNow.mockRejectedValue(new Error('SYNTHETIC-PRIVATE /private/update'));
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
      notices.get('relaunch-error-0.3.2')?.action?.onClick?.();
      await vi.waitFor(() =>
        expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(
          outcome === 'refusal'
            ? "Couldn't confirm that Cloud sync stopped. The update hasn't started. Try again."
            : "Couldn't start the update. Try again.",
        ),
      );
      expect(labelText(pickActiveNotice([...notices.values()])?.action?.label)).toBe('Try again');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
      notices.delete('relaunch-error-0.3.2');
      expect(pickActiveNotice([...notices.values()])).toBeNull();
    } finally {
      detach();
    }
  },
);

test.each(['refusal', 'rejection'] as const)(
  'a blocked retry restores the latest announced update after %s',
  async (outcome) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockResolvedValueOnce({ ok: false, reason: 'cloud-recovery-held' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ok: true, status: 'installing' });
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      notices.get('update-downloaded')?.action?.onClick?.();
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(true));
      notices.get('relaunch-error-0.3.2')?.action?.onClick?.();
      bridge._downloaded?.({ version: '0.3.3' });
      expect(bodyText(pickActiveNotice([...notices.values()]))).toBe('Relaunching to update…');
      if (outcome === 'refusal') pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
      else pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.3')).toBe(true));
      notices.delete('relaunch-error-0.3.3');
      const ready = pickActiveNotice([...notices.values()]);
      expect(bodyText(ready)).toBe(t(toastABody('0.3.3')));
      expect(labelText(ready?.action?.label)).toBe('Relaunch');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
      ready?.action?.onClick?.();
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => expect(notices.has('update-downloaded')).toBe(false));
    } finally {
      pending.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('a withdrawn downloaded update is not restored after relaunch refusal', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._downloaded?.({ version: '0.3.2' });
    notices.get('update-downloaded')?.action?.onClick?.();
    bridge._downloaded?.({ version: null });
    pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.2')).toBe(true));
    notices.delete('relaunch-error-0.3.2');
    expect(pickActiveNotice([...notices.values()])).toBeNull();
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test('a terminal update broadcast supersedes its older request result and leaves one latest-version warning', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._downloaded?.({ version: '0.3.2' });
    notices.get('update-downloaded')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    pending.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await pending.promise;
    expect([...notices.keys()].filter((id) => id.startsWith('relaunch-error-'))).toEqual([
      'relaunch-error-0.3.3',
    ]);
    notices.delete('relaunch-error-0.3.3');
    expect(bodyText(pickActiveNotice([...notices.values()]))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['event-first', 'reply-first'] as const)(
  'a terminal Cloud refusal preserves manual download after failed-install Retry with %s settlement',
  async (order) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    const retry = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(retry.promise);
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const version = '0.3.2';
    const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
    const refuse = async (
      attempt: typeof pending,
      reason: 'cloud-recovery-held' | 'cloud-drain-incomplete',
    ) => {
      const broadcast = () => {
        bridge._downloaded?.({ version });
        bridge._relaunchFailed?.({ version, reason });
      };
      if (order === 'event-first') broadcast();
      attempt.resolve({ ok: false, reason });
      await attempt.promise;
      if (order === 'reply-first') broadcast();
    };
    try {
      bridge._relaunchFailed?.({ version, downloadUrl });
      notices.get(`install-failed-${version}`)?.action?.onClick?.();
      await refuse(pending, 'cloud-recovery-held');
      expect(pickActiveNotice([...notices.values()])?.id).toBe(`relaunch-error-${version}`);
      notices.get(`relaunch-error-${version}`)?.action?.onClick?.();
      await refuse(retry, 'cloud-drain-incomplete');
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2);
      expect(pickActiveNotice([...notices.values()])?.id).toBe(`relaunch-error-${version}`);
      notices.delete(`relaunch-error-${version}`);
      const manual = notices.get(`install-failed-${version}`);
      expect(labelText(manual?.secondaryAction?.label)).toBe('Download');
      expect(manual?.secondaryAction).toMatchObject({ kind: 'external', href: downloadUrl });
      expect(labelText(manual?.action?.label)).toBe('Try again');
      expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody(version)));
    } finally {
      pending.resolve({ ok: true, status: 'installing' });
      retry.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('a reply-first not-pending outcome withdraws ready and manual recovery before its broadcast', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    bridge._downloaded?.({ version: '0.3.2' });
    const staleRetry = notices.get('install-failed-0.3.2')?.action?.onClick;
    staleRetry?.();
    pending.resolve({ ok: true, status: 'not-pending' });
    await pending.promise;
    expect(notices.has('update-downloaded')).toBe(false);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    bridge._relaunchFailed?.({
      version: '0.3.2',
      dismissPending: true,
      reason: 'no-longer-pending',
    });
    expect(notices.has('update-downloaded')).toBe(false);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    bridge._downloaded?.({ version: '0.3.3' });
    bridge.update.relaunchNow.mockResolvedValue({ ok: false, reason: 'cloud-drain-incomplete' });
    staleRetry?.();
    await vi.waitFor(() => expect(notices.has('relaunch-error-0.3.3')).toBe(true));
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'not-pending' });
    detach();
  }
});

test('a newer-version retry clears the older manual card during progress and restores it after refusal', async () => {
  const bridge = makeFakeBridge();
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-recovery-held' });
    first.resolve({ ok: false, reason: 'cloud-recovery-held' });
    await first.promise;
    notices.get('relaunch-error-0.3.3')?.action?.onClick?.();
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    const active = pickActiveNotice([...notices.values()]);
    expect(bodyText(active)).toBe('Relaunching to update…');
    expect(active?.dismissible).toBe(false);
    bridge._downloaded?.({ version: '0.3.3' });
    bridge._relaunchFailed?.({ version: '0.3.3', reason: 'cloud-drain-incomplete' });
    second.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
    await second.promise;
    notices.delete('relaunch-error-0.3.3');
    expect(notices.get('install-failed-0.3.2')?.secondaryAction).toMatchObject({
      kind: 'external',
      href: downloadUrl,
    });
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    first.resolve({ ok: true, status: 'installing' });
    second.resolve({ ok: true, status: 'installing' });
    detach();
  }
});

test.each(['event-first', 'rejection-first'] as const)(
  'generic relaunch failure preserves manual recovery with %s settlement',
  async (order) => {
    const bridge = makeFakeBridge();
    const pending = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow.mockReturnValue(pending.promise);
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
    const failed = () => {
      bridge._downloaded?.({ version: '0.3.2' });
      bridge._relaunchFailed?.({ version: '0.3.2', message: 'could not save the update state' });
    };
    try {
      bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
      notices.get('install-failed-0.3.2')?.action?.onClick?.();
      if (order === 'event-first') failed();
      pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await pending.promise.catch(() => undefined);
      if (order === 'rejection-first') failed();
      expect(pickActiveNotice([...notices.values()])?.id).toBe('relaunch-error-0.3.2');
      const recovery = notices.get('install-failed-0.3.2');
      expect(labelText(recovery?.secondaryAction?.label)).toBe('Download');
      expect(recovery?.secondaryAction).toMatchObject({ kind: 'external', href: downloadUrl });
      expect(labelText(recovery?.action?.label)).toBe('Try again');
      expect(JSON.stringify([...notices.values()])).not.toContain('SYNTHETIC-PRIVATE');
    } finally {
      detach();
    }
  },
);

test.each([
  ['relaunching', 'card-first'],
  ['relaunching', 'progress-first'],
  ['fetching-latest', 'card-first'],
  ['fetching-latest', 'progress-first'],
] as const)(
  'the didn’t-install card stays ahead of %s progress started elsewhere, %s',
  (progress, order) => {
    const bridge = makeFakeBridge();
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    const armCard = () =>
      bridge._relaunchFailed?.({
        version: '0.3.2',
        downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
      });
    try {
      if (order === 'card-first') armCard();
      bridge._downloaded?.({ version: '0.3.2' });
      if (order === 'progress-first') armCard();
      if (progress === 'relaunching') bridge._relaunching?.({ version: '0.3.2' });
      else bridge._fetchingLatest?.({ version: '0.3.2' });
      expect(notices.get('update-downloaded')?.dismissible).toBe(false);
      expect(pickActiveNotice([...notices.values()])?.id).toBe('install-failed-0.3.2');
    } finally {
      detach();
    }
  },
);

test.each(['refusal', 'rejection'] as const)(
  'late %s from an older attempt cannot replace newer retry progress',
  async (outcome) => {
    const bridge = makeFakeBridge();
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    bridge.update.relaunchNow
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const notices = new Map<string, UpdateNotice>();
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      (notice) => notices.set(notice.id, notice),
      (id) => notices.delete(id),
    );
    try {
      bridge._downloaded?.({ version: '0.3.2' });
      notices.get('update-downloaded')?.action?.onClick?.();
      bridge._relaunchFailed?.({ version: '0.3.2', reason: 'cloud-recovery-held' });
      const retry = notices.get('relaunch-error-0.3.2')?.action?.onClick;
      retry?.();
      if (outcome === 'refusal') first.resolve({ ok: false, reason: 'cloud-drain-incomplete' });
      else first.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
      await first.promise.catch(() => undefined);
      const active = pickActiveNotice([...notices.values()]);
      expect(bodyText(active)).toBe('Relaunching to update…');
      expect(active?.dismissible).toBe(false);
      retry?.();
      expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(2);
    } finally {
      first.resolve({ ok: true, status: 'installing' });
      second.resolve({ ok: true, status: 'installing' });
      detach();
    }
  },
);

test('an installing acknowledgment retains manual recovery for a later generic watchdog failure', async () => {
  const bridge = makeFakeBridge();
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  const downloadUrl = 'https://github.com/inkeep/openknowledge/releases';
  try {
    bridge._relaunchFailed?.({ version: '0.3.2', downloadUrl });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    await vi.waitFor(() => expect(notices.has('update-downloaded')).toBe(false));
    bridge._downloaded?.({ version: '0.3.2' });
    bridge._relaunchFailed?.({ version: '0.3.2', message: 'the update timed out' });
    expect(notices.get('install-failed-0.3.2')?.secondaryAction).toMatchObject({
      kind: 'external',
      href: downloadUrl,
    });
  } finally {
    detach();
  }
});

test('explicit withdrawal prevents a late rejection from restoring manual recovery', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: null });
    pending.reject(new Error('SYNTHETIC-PRIVATE /private/update'));
    await pending.promise.catch(() => undefined);
    expect(notices.has('install-failed-0.3.2')).toBe(false);
    expect(notices.has('update-downloaded')).toBe(false);
  } finally {
    detach();
  }
});

test('a manual install outcome restores recovery and the latest announced offer', async () => {
  const bridge = makeFakeBridge();
  const pending = Promise.withResolvers<unknown>();
  bridge.update.relaunchNow.mockReturnValue(pending.promise);
  const notices = new Map<string, UpdateNotice>();
  const detach = attachUpdateSubscribers(
    castBridge(bridge),
    (notice) => notices.set(notice.id, notice),
    (id) => notices.delete(id),
  );
  try {
    bridge._relaunchFailed?.({
      version: '0.3.2',
      downloadUrl: 'https://github.com/inkeep/openknowledge/releases',
    });
    notices.get('install-failed-0.3.2')?.action?.onClick?.();
    bridge._downloaded?.({ version: '0.3.3' });
    pending.resolve({ ok: true, status: 'manual' });
    await pending.promise;
    expect(labelText(notices.get('install-failed-0.3.2')?.secondaryAction?.label)).toBe('Download');
    expect(bodyText(notices.get('update-downloaded'))).toBe(t(toastABody('0.3.3')));
  } finally {
    pending.resolve({ ok: true, status: 'manual' });
    detach();
  }
});

describe('download progress — ok:update:download-progress', () => {
  function attach() {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    const progress: Array<{ version: string; percent: number } | null> = [];
    attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      (id: string) => {
        dismissed.push(id);
      },
      undefined,
      undefined,
      (value) => {
        progress.push(value);
      },
    );
    return { bridge, addNotice, dismissed, progress };
  }

  test('a background download shows nothing', () => {
    const { bridge, addNotice, progress } = attach();
    bridge._downloadProgress?.({ version: '1.8.0', percent: 40 });
    expect(addNotice).not.toHaveBeenCalled();
    expect(progress).toEqual([]);
  });

  test('after Getting the latest version, the card turns into the download once and then only its percent moves', () => {
    const { bridge, addNotice, progress } = attach();
    bridge._fetchingLatest?.({ version: '1.7.0' });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 12 });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 57 });

    const downloading = addNotice.mock.calls.slice(1).map((c) => c[0] as UpdateNotice);
    expect(downloading).toHaveLength(1);
    expect(downloading[0]?.id).toBe('update-downloaded');
    expect(bodyText(downloading[0])).toBe('Downloading version 1.8.0');
    expect(downloading[0]?.showsDownloadProgress).toBe(true);
    expect(downloading[0]?.dismissible).toBe(false);
    expect(progress.at(-1)).toEqual({ version: '1.8.0', percent: 57 });
  });

  test('relaunching replaces the download card and later progress stays silent', () => {
    const { bridge, addNotice, progress } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 100 });
    bridge._relaunching?.({ version: '1.8.0' });
    const callsAfterRelaunch = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.8.0', percent: 100 });

    expect(bodyText(addNotice.mock.calls.at(-1)?.[0])).toBe('Relaunching to update…');
    expect(addNotice).toHaveBeenCalledTimes(callsAfterRelaunch);
    expect(progress.at(-1)).toEqual({ version: '1.8.0', percent: 100 });
  });

  test('a failed relaunch withdraws the download card at its last percent, and later progress stays silent', () => {
    const { bridge, addNotice, dismissed, progress } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloadProgress?.({ version: '1.8.0', percent: 30 });
    bridge._relaunchFailed?.({ version: '1.8.0', message: 'boom', dismissPending: true });
    const callsAfterFailure = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.8.0', percent: 45 });

    expect(dismissed).toContain('update-downloaded');
    expect(progress.at(-1)).toEqual({ version: '1.8.0', percent: 30 });
    expect(addNotice).toHaveBeenCalledTimes(callsAfterFailure);
  });

  test('an update that finishes downloading during a relaunch started elsewhere ends the fetch, so a later download stays silent', () => {
    const { bridge, addNotice } = attach();
    bridge._fetchingLatest?.({ version: '1.8.0' });
    bridge._downloaded?.({ version: '1.8.0' });
    const callsAfterDownloaded = addNotice.mock.calls.length;
    bridge._downloadProgress?.({ version: '1.9.0', percent: 10 });

    expect(bodyText(addNotice.mock.calls.at(-1)?.[0])).toBe(t(toastABody('1.8.0')));
    expect(addNotice).toHaveBeenCalledTimes(callsAfterDownloaded);
  });
});

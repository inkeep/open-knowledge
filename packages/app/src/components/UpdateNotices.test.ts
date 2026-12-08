import { describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  addSchemaIncompatibilityNotice,
  appendErrorDetail,
  attachUpdateSubscribers,
  INSTALL_FAILED_DOWNLOAD_ACTION,
  INSTALL_FAILED_RETRY_ACTION,
  installFailedBody,
  pickActiveNotice,
  TOAST_A_ACTION,
  TOAST_A_ERROR_BODY,
  TOAST_A_FETCHING_LATEST_BODY,
  TOAST_A_PROGRESS_BODY,
  TOAST_B_ACTION,
  TOAST_C_ACTION,
  TOAST_C_BODY,
  TOAST_E_ACTION_RESET,
  TOAST_E_ERROR_BODY,
  toastABody,
  toastBBody,
  toastEBody,
  type UpdateNotice,
  WHATS_NEW_AUTO_DISMISS_MS,
} from './UpdateNotices';

type UpdateDownloadedCb = (info: { version: string | null }) => void;
type RelaunchingCb = (info: { version: string }) => void;
type FetchingLatestCb = (info: { version: string }) => void;
type RelaunchFailedCb = (info: {
  version: string;
  message?: string;
  downloadUrl?: string;
  dismissPending?: boolean;
  reason?: 'no-longer-pending';
}) => void;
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
  update: {
    relaunchNow: ReturnType<typeof vi.fn>;
    checkNow: ReturnType<typeof vi.fn>;
    dismissWhatsNew: ReturnType<typeof vi.fn>;
    dismissDownloaded: ReturnType<typeof vi.fn>;
    setMode: ReturnType<typeof vi.fn>;
  };
  state: {
    query: ReturnType<typeof vi.fn>;
    resetIncompatible: ReturnType<typeof vi.fn>;
  };
  shell: { openExternal: ReturnType<typeof vi.fn> };
  _downloaded?: UpdateDownloadedCb;
  _relaunching?: RelaunchingCb;
  _fetchingLatest?: FetchingLatestCb;
  _relaunchFailed?: RelaunchFailedCb;
  _whatsNew?: WhatsNewCb;
  _whatsNewDismissed?: WhatsNewDismissedCb;
  _stuckHint?: StuckHintCb;
  _manualCheck?: ManualCheckCb;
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
    update: {
      relaunchNow: vi.fn(() => Promise.resolve(undefined)),
      checkNow: vi.fn(() => Promise.resolve(undefined)),
      dismissWhatsNew: vi.fn(() => Promise.resolve(undefined)),
      dismissDownloaded: vi.fn(() => Promise.resolve(undefined)),
      setMode: vi.fn(() => Promise.resolve(undefined)),
    },
    state: {
      query: vi.fn(() => Promise.resolve({ channel: 'latest', schemaIncompatibility: null })),
      resetIncompatible: vi.fn(() => Promise.resolve(undefined)),
    },
    shell: { openExternal: vi.fn(() => Promise.resolve(undefined)) },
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

describe('copy helpers (minimal-wording revision)', () => {
  test('toastABody formats the version-specific pending-install string', () => {
    expect(toastABody('0.1.1')).toBe('Version 0.1.1 ready to install');
    expect(toastABody('2.0.0-beta.1')).toBe('Version 2.0.0-beta.1 ready to install');
  });

  test('toastBBody formats the "Updated to Version <X>" string', () => {
    expect(toastBBody('0.1.1')).toBe('Updated to Version 0.1.1');
    expect(toastBBody('2.0.0-beta.1')).toBe('Updated to Version 2.0.0-beta.1');
  });

  test('canonical copy strings match the single-card minimal revision', () => {
    expect(TOAST_A_ACTION).toBe('Relaunch');
    expect(TOAST_B_ACTION).toBe('Release notes');
    expect(TOAST_C_BODY).toBe('Updates paused');
    expect(TOAST_C_ACTION).toBe('Download');
  });

  test('TOAST_A_PROGRESS_BODY is the immediate in-progress feedback for a Relaunch click', () => {
    expect(TOAST_A_PROGRESS_BODY).toBe('Relaunching to install the update…');
  });

  test('toastEBody interpolates the running build version into the refuse-downgrade body', () => {
    expect(toastEBody('0.3.0')).toBe(
      'Your settings and recent projects were saved by a newer build than this one (v0.3.0). Reset to defaults to continue.',
    );
    expect(toastEBody('0.4.0-beta.3')).toBe(
      'Your settings and recent projects were saved by a newer build than this one (v0.4.0-beta.3). Reset to defaults to continue.',
    );
  });

  test('Notice E action copy names the consequence honestly', () => {
    expect(TOAST_E_ACTION_RESET).toBe('Reset to defaults');
  });

  test('TOAST_E_ERROR_BODY is the retry message for a Reset failure', () => {
    expect(TOAST_E_ERROR_BODY).toBe('Recovery action failed — please try again');
  });
});

describe('appendErrorDetail', () => {
  test('Error with non-empty message → "{base}: {message}"', () => {
    const result = appendErrorDetail('Reset failed', new Error('disk full'));
    expect(result).toBe('Reset failed: disk full');
  });

  test('Error with empty message → base only (no trailing colon)', () => {
    const result = appendErrorDetail('Reset failed', new Error(''));
    expect(result).toBe('Reset failed');
  });

  test('non-Error rejection (string) → base only', () => {
    const result = appendErrorDetail('Reset failed', 'string-throw');
    expect(result).toBe('Reset failed');
  });

  test('undefined rejection → base only', () => {
    const result = appendErrorDetail('Reset failed', undefined);
    expect(result).toBe('Reset failed');
  });
});

describe('attachUpdateSubscribers — registration', () => {
  test('subscribes to all eight update channels on the bridge', () => {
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
  test('repeated started events reuse the notice id and replace the pending expiry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      undefined,
      undefined,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'started' });
      expect(addNotice).toHaveBeenCalledTimes(2);
      expect(addNotice.mock.calls.map(([notice]) => notice.id)).toEqual([
        'update-checking',
        'update-checking',
      ]);
      expect(dismissNotice).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 45));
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
    const unsubscribe = attachUpdateSubscribers(
      castBridge(bridge),
      () => {},
      dismissNotice,
      undefined,
      undefined,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      unsubscribe();
      await new Promise((resolve) => setTimeout(resolve, 45));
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
    expect(notice.body).toBe('Checking for updates…');
    expect(notice.action).toBeUndefined();
    expect(notice.priority).toBe(3);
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
    const unsubscribe = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      undefined,
      undefined,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      expect(dismissNotice).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 45));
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
    const unsubscribe = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      undefined,
      undefined,
      15,
    );
    try {
      bridge._manualCheck?.({ phase: 'started' });
      bridge._manualCheck?.({ phase: 'settled' });
      expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('update-checking');
      dismissNotice.mockClear();
      await new Promise((resolve) => setTimeout(resolve, 45));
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
    expect(inProgress.body).toBe(TOAST_A_PROGRESS_BODY);
    expect(inProgress.action).toBeUndefined();
    expect(inProgress.priority).toBe(2);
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
    expect(fetching.body).toBe(TOAST_A_FETCHING_LATEST_BODY);
    expect(fetching.action).toBeUndefined();
    expect(fetching.priority).toBe(2);
    expect(fetching.dismissible).toBe(false);
  });

  test('the fetching card is worded apart from the relaunching one', () => {
    expect(TOAST_A_FETCHING_LATEST_BODY).toBe('Getting the latest version…');
    expect(TOAST_A_FETCHING_LATEST_BODY).not.toBe(TOAST_A_PROGRESS_BODY);
  });

  test('the fetching card gives way to the relaunching card in place', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);

    bridge._fetchingLatest?.({ version: '0.1.1' });
    bridge._relaunching?.({ version: '0.1.1' });

    const [first, second] = addNotice.mock.calls.map((c) => c[0] as UpdateNotice);
    expect(first?.id).toBe(second?.id);
    expect(first?.body).toBe(TOAST_A_FETCHING_LATEST_BODY);
    expect(second?.body).toBe(TOAST_A_PROGRESS_BODY);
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
    expect(error.body).toBe(`${TOAST_A_ERROR_BODY}: the update timed out`);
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
    expect(notice.body).toBe('This update is no longer ready to install.');
    expect(notice.body).not.toContain(TOAST_A_ERROR_BODY);
    expect(notice.variant).toBeUndefined();
    expect(notice.priority).toBe(1);
    expect(notice.action?.label).toBe('Check for updates');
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
    notice.action?.onClick();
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
    notice.action?.onClick();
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

  test('an ordinary relaunch-failed leaves the banner alone (main re-arms it)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissed: string[] = [];
    attachUpdateSubscribers(castBridge(bridge), addNotice, (id: string) => {
      dismissed.push(id);
    });

    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });

    expect(dismissed).not.toContain('update-downloaded');
  });

  test('onUpdateRelaunchFailed → error notice with detail, same id as the rejection path', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({ version: '0.1.1', message: 'App Still Running Error' });
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(errorNotice.body).toBe(`${TOAST_A_ERROR_BODY}: App Still Running Error`);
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
    expect(errorNotice.body).toBe(TOAST_A_ERROR_BODY);
  });

  test('boot-detected failed install (downloadUrl present) → richer two-action card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._relaunchFailed?.({
      version: '0.16.0-beta.3',
      downloadUrl: 'https://github.com/inkeep/open-knowledge/releases',
    });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(notice.id).toBe('install-failed-0.16.0-beta.3');
    expect(notice.body).toBe(installFailedBody('0.16.0-beta.3'));
    expect(notice.variant).toBe('error');
    expect(notice.action?.label).toBe(INSTALL_FAILED_RETRY_ACTION);
    expect(notice.secondaryAction?.label).toBe(INSTALL_FAILED_DOWNLOAD_ACTION);
  });

  test('failed-install Retry invokes relaunchNow; Download manually opens the URL', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const url = 'https://github.com/inkeep/open-knowledge/releases';
    bridge._relaunchFailed?.({ version: '0.16.0-beta.3', downloadUrl: url });
    const notice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    notice.action?.onClick();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
    notice.secondaryAction?.onClick();
    expect(bridge.shell.openExternal).toHaveBeenCalledWith(url);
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
    expect(reArmed.body).toBe(toastABody('0.1.1'));
    expect(reArmed.action?.label).toBe(TOAST_A_ACTION);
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
    expect(notice.body).toBe(toastABody('0.1.1'));
    expect(notice.id).toBe('update-downloaded');
    expect(notice.action?.label).toBe(TOAST_A_ACTION);
    expect(notice.variant).toBeUndefined();
    expect(notice.priority).toBe(4);
    expect(notice.dismissible).toBeUndefined();
  });

  test('action onClick invokes bridge.update.relaunchNow', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick();
    expect(bridge.update.relaunchNow).toHaveBeenCalledTimes(1);
  });

  test('action onClick synchronously swaps Toast A in-place to a button-less, non-dismissible in-progress card', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const armed = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    armed.action?.onClick();
    const inProgress = addNotice.mock.calls[1]?.[0] as UpdateNotice;
    expect(inProgress.id).toBe('update-downloaded');
    expect(inProgress.body).toBe(TOAST_A_PROGRESS_BODY);
    expect(inProgress.action).toBeUndefined();
    expect(inProgress.priority).toBe(2);
    expect(inProgress.dismissible).toBe(false);
  });

  test('relaunchNow rejection → error notice with appended detail + armed card restored for retry', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const noticeA = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    noticeA.action?.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(addNotice).toHaveBeenCalledTimes(4);
    const reArmed = addNotice.mock.calls[2]?.[0] as UpdateNotice;
    expect(reArmed.id).toBe('update-downloaded');
    expect(reArmed.body).toBe(toastABody('0.1.1'));
    expect(reArmed.action?.label).toBe(TOAST_A_ACTION);
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.body).toBe(`${TOAST_A_ERROR_BODY}: quitAndInstall failed`);
    expect(errorNotice.id).toBe('relaunch-error-0.1.1');
    expect(errorNotice.variant).toBe('error');
    expect(errorNotice.action).toBeUndefined();
    expect(errorNotice.priority).toBe(1);
  });

  test('relaunchNow non-Error rejection (string throw) → error notice without trailing colon', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject('not-an-error'));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const noticeA = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    noticeA.action?.onClick();
    await Promise.resolve();
    await Promise.resolve();
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.body).toBe(TOAST_A_ERROR_BODY);
  });

  test('relaunchNow success → no error notice (armed card + in-progress swap only)', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick();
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
    notice.action?.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith('update-downloaded');
  });

  test('relaunchNow rejection → dismissNotice does NOT fire (error notice takes over)', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    dismissNotice.mockClear();
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice).not.toHaveBeenCalled();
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
    expect(calls[1]?.body).toBe(toastABody('0.1.2'));
  });

  test('error notice after supersession carries latest version (closure freshness)', async () => {
    const bridge = makeFakeBridge();
    bridge.update.relaunchNow = vi.fn(() => Promise.reject(new Error('quitAndInstall failed')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    bridge._downloaded?.({ version: '0.1.1' });
    bridge._downloaded?.({ version: '0.1.2' });
    const latest = addNotice.mock.calls[1]?.[0] as UpdateNotice;
    latest.action?.onClick();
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
    const releaseUrl = 'https://github.com/inkeep/open-knowledge/releases/tag/v0.3.1';
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.body).toBe('Updated to Version 0.3.1');
    expect(notice.id).toBe('whats-new-0.3.1');
    expect(notice.action?.label).toBe(TOAST_B_ACTION);
    expect(notice.variant).toBe('success');
    expect(notice.priority).toBe(5);
    notice.action?.onClick();
    expect(bridge.shell.openExternal).toHaveBeenCalledWith(releaseUrl);
  });

  test('canonical auto-dismiss window is one minute', () => {
    expect(WHATS_NEW_AUTO_DISMISS_MS).toBe(60_000);
  });

  test('notice self-dismisses after the auto-dismiss window', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl: 'https://example.com/r' });
    expect(dismissNotice).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-0.3.1');
  });

  test('unsubscribe clears the pending auto-dismiss timer', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const unsubscribe = attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl: 'https://example.com/r' });
    unsubscribe();
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).not.toHaveBeenCalled();
  });

  test('two whats-new events each schedule an independent auto-dismiss timer', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    bridge._whatsNew?.({ version: '0.3.0', releaseUrl: 'https://example.com/r0' });
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl: 'https://example.com/r1' });
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-0.3.0');
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-0.3.1');
    expect(dismissNotice).toHaveBeenCalledTimes(2);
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

  test('auto-dismiss also notifies main so the other windows clear in lockstep', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15);
    bridge._whatsNew?.({ version: '0.3.1', releaseUrl: 'https://example.com/r' });
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('whats-new-0.3.1');
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledWith('0.3.1');
    bridge.update.dismissWhatsNew.mockClear();
    const notice = addNotice.mock.calls[0]?.[0];
    expect(notice?.onDismiss).toBeTypeOf('function');
    notice?.onDismiss?.();
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledExactlyOnceWith('0.3.1');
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

describe('Notice B — combined subscribe path', () => {
  test('eligible → combined notice: distinct id, whatsNew data, onShown + dismissWhatsNew at creation, no auto-dismiss', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const onShown = vi.fn<(version: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15, {
      isEligible: () => true,
      onShown,
    });
    bridge._whatsNew?.({ version: '1.4.0', releaseUrl: 'https://example.com/r' });

    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.id).toBe('whats-new-combined-1.4.0');
    expect(notice.combinedSubscribe).toBe(true);
    expect(notice.whatsNew).toEqual({ version: '1.4.0', releaseUrl: 'https://example.com/r' });
    expect(onShown).toHaveBeenCalledWith('1.4.0');
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledWith('1.4.0');
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).not.toHaveBeenCalled();
  });

  test('ineligible → plain notice with auto-dismiss (combined branch skipped, onShown not called)', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const onShown = vi.fn<(version: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 15, {
      isEligible: () => false,
      onShown,
    });
    bridge._whatsNew?.({ version: '1.4.0', releaseUrl: 'https://example.com/r' });

    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.id).toBe('whats-new-1.4.0');
    expect(notice.combinedSubscribe).toBeUndefined();
    expect(onShown).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-1.4.0');
  });

  test('onWhatsNewDismissed echo does not remove the combined card (distinct id is load-bearing)', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice, dismissNotice, 60_000, {
      isEligible: () => true,
      onShown: () => {},
    });
    bridge._whatsNew?.({ version: '1.4.0', releaseUrl: 'https://example.com/r' });
    bridge._whatsNewDismissed?.({ version: '1.4.0' });
    expect(dismissNotice).toHaveBeenCalledWith('whats-new-1.4.0');
    expect(dismissNotice).not.toHaveBeenCalledWith('whats-new-combined-1.4.0');
  });
});

describe('Notice C — ok:update:stuck-hint', () => {
  test('emits notice with D12 copy + download URL action', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    attachUpdateSubscribers(castBridge(bridge), addNotice);
    const downloadUrl = 'https://github.com/inkeep/open-knowledge/releases';
    bridge._stuckHint?.({ downloadUrl });
    expect(addNotice).toHaveBeenCalledTimes(1);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    expect(notice.body).toBe(TOAST_C_BODY);
    expect(notice.id).toBe('update-stuck-hint');
    expect(notice.action?.label).toBe(TOAST_C_ACTION);
    expect(notice.priority).toBe(0);
    notice.action?.onClick();
    expect(bridge.shell.openExternal).toHaveBeenCalledWith(downloadUrl);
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
    expect(notice.body).toBe(toastEBody('0.3.0'));
    expect(notice.priority).toBe(0);
    expect(notice.action?.label).toBe(TOAST_E_ACTION_RESET);
    expect(notice.secondaryAction).toBeUndefined();
  });

  test('Reset action invokes bridge.state.resetIncompatible', () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick();
    expect(bridge.state.resetIncompatible).toHaveBeenCalledTimes(1);
  });

  test('Reset success → dismissNotice fires for the active id', async () => {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice, dismissNotice);
    const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    notice.action?.onClick();
    await Promise.resolve();
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith('schema-incompatibility-2');
  });

  test('Reset rejection → parent dismissed + error notice with spec shape and appended detail', async () => {
    const bridge = makeFakeBridge();
    bridge.state.resetIncompatible = vi.fn(() => Promise.reject(new Error('disk fail')));
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    addSchemaIncompatibilityNotice(castBridge(bridge), diagnostic, addNotice, dismissNotice);
    const initial = addNotice.mock.calls[0]?.[0] as UpdateNotice;
    initial.action?.onClick();
    await Promise.resolve();
    await Promise.resolve();
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledWith(initial.id);
    const errorNotice = addNotice.mock.calls.at(-1)?.[0] as UpdateNotice;
    expect(errorNotice.id).toBe('schema-incompatibility-error-2');
    expect(errorNotice.body).toBe(`${TOAST_E_ERROR_BODY}: disk fail`);
    expect(errorNotice.variant).toBe('error');
    expect(errorNotice.priority).toBe(0);
    expect(errorNotice.action).toBeUndefined();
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
  const a: UpdateNotice = { id: 'a', body: 'A', priority: 4 };
  const checking: UpdateNotice = { id: 'update-checking', body: 'Checking', priority: 3 };
  const b: UpdateNotice = { id: 'b', body: 'B', priority: 5 };
  const c: UpdateNotice = { id: 'c', body: 'C', priority: 0 };
  const err: UpdateNotice = { id: 'err', body: 'Err', priority: 1, variant: 'error' };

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
      expect(pickActiveNotice(notices)?.body).toBe(
        stage === 'relaunching' ? TOAST_A_PROGRESS_BODY : TOAST_A_FETCHING_LATEST_BODY,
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

describe('Notice B yields to the 1.0 corner card', () => {
  function makeV1CornerCard(initiallyUp: boolean) {
    let up = initiallyUp;
    const listeners = new Set<() => void>();
    return {
      signal: {
        isUp: () => up,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      },
      comesUp: () => {
        up = true;
        for (const listener of listeners) listener();
      },
      goesAway: () => {
        up = false;
        for (const listener of listeners) listener();
      },
    };
  }

  function attachWithCard(card: ReturnType<typeof makeV1CornerCard>, eligible: boolean) {
    const bridge = makeFakeBridge();
    const addNotice = vi.fn<(notice: UpdateNotice) => void>(() => {});
    const dismissNotice = vi.fn<(id: string) => void>(() => {});
    const onShown = vi.fn<(version: string) => void>(() => {});
    const detach = attachUpdateSubscribers(
      castBridge(bridge),
      addNotice,
      dismissNotice,
      WHATS_NEW_AUTO_DISMISS_MS,
      { isEligible: () => eligible, onShown },
      undefined,
      card.signal,
    );
    onTestFinished(detach);
    return { bridge, addNotice, dismissNotice, onShown };
  }

  function useFakeTimeouts() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  test('an "Updated to Version" notice showing when the 1.0 card comes up is withdrawn, reported dismissed, and stays gone', () => {
    useFakeTimeouts();
    const card = makeV1CornerCard(false);
    const { bridge, addNotice, dismissNotice } = attachWithCard(card, false);

    bridge._whatsNew?.({ version: '0.31.0', releaseUrl: 'https://example.com/r' });
    expect(addNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'whats-new-0.31.0', body: 'Updated to Version 0.31.0' }),
    );
    expect(bridge.update.dismissWhatsNew).not.toHaveBeenCalled();

    card.comesUp();

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('whats-new-0.31.0');
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledExactlyOnceWith('0.31.0');

    card.goesAway();
    vi.advanceTimersByTime(WHATS_NEW_AUTO_DISMISS_MS);

    expect(addNotice).toHaveBeenCalledTimes(1);
    expect(dismissNotice).toHaveBeenCalledTimes(1);
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledTimes(1);
  });

  test.for([
    { newsletter: 'offered', eligible: true },
    { newsletter: 'not offered', eligible: false },
  ])(
    'a post-update event that arrives while the 1.0 card is up, newsletter $newsletter, shows nothing, records no newsletter showing, and is reported dismissed',
    ({ eligible }) => {
      useFakeTimeouts();
      const card = makeV1CornerCard(true);
      const { bridge, addNotice, dismissNotice, onShown } = attachWithCard(card, eligible);

      bridge._whatsNew?.({ version: '0.31.0', releaseUrl: 'https://example.com/r' });

      expect(addNotice).not.toHaveBeenCalled();
      expect(onShown).not.toHaveBeenCalled();
      expect(bridge.update.dismissWhatsNew).toHaveBeenCalledExactlyOnceWith('0.31.0');

      card.goesAway();
      vi.advanceTimersByTime(WHATS_NEW_AUTO_DISMISS_MS);

      expect(addNotice).not.toHaveBeenCalled();
      expect(dismissNotice).not.toHaveBeenCalled();
      expect(bridge.update.dismissWhatsNew).toHaveBeenCalledTimes(1);
    },
  );

  test('the combined "Stay in the loop" card showing when the 1.0 card comes up is withdrawn and stays gone, keeping its newsletter record', () => {
    const card = makeV1CornerCard(false);
    const { bridge, addNotice, dismissNotice, onShown } = attachWithCard(card, true);

    bridge._whatsNew?.({ version: '0.31.0', releaseUrl: 'https://example.com/r' });
    expect(addNotice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'whats-new-combined-0.31.0', combinedSubscribe: true }),
    );
    expect(onShown).toHaveBeenCalledExactlyOnceWith('0.31.0');
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledExactlyOnceWith('0.31.0');

    card.comesUp();

    expect(dismissNotice).toHaveBeenCalledExactlyOnceWith('whats-new-combined-0.31.0');

    card.goesAway();

    expect(addNotice).toHaveBeenCalledTimes(1);
    expect(onShown).toHaveBeenCalledTimes(1);
    expect(bridge.update.dismissWhatsNew).toHaveBeenCalledTimes(1);
  });

  test.for([
    {
      closedBy: 'its × button',
      close: (notice: UpdateNotice, _bridge: FakeBridge) => notice.onDismiss?.(),
    },
    {
      closedBy: 'its timer',
      close: (_notice: UpdateNotice, _bridge: FakeBridge) =>
        vi.advanceTimersByTime(WHATS_NEW_AUTO_DISMISS_MS),
    },
    {
      closedBy: 'another window',
      close: (_notice: UpdateNotice, bridge: FakeBridge) =>
        bridge._whatsNewDismissed?.({ version: '0.31.0' }),
    },
  ])(
    'an "Updated to Version" notice already closed by $closedBy is not reported again when the 1.0 card comes up',
    ({ close }) => {
      useFakeTimeouts();
      const card = makeV1CornerCard(false);
      const { bridge, addNotice } = attachWithCard(card, false);
      bridge._whatsNew?.({ version: '0.31.0', releaseUrl: 'https://example.com/r' });
      const notice = addNotice.mock.calls[0]?.[0] as UpdateNotice;
      close(notice, bridge);
      const reportsBeforeCard = bridge.update.dismissWhatsNew.mock.calls.length;

      card.comesUp();

      expect(bridge.update.dismissWhatsNew).toHaveBeenCalledTimes(reportsBeforeCard);
    },
  );

  test('other corner notices still show while the 1.0 card is up', () => {
    const card = makeV1CornerCard(true);
    const { bridge, addNotice } = attachWithCard(card, false);

    bridge._downloaded?.({ version: '0.31.0' });
    bridge._manualCheck?.({ phase: 'started' });
    bridge._stuckHint?.({ downloadUrl: 'https://example.com/download' });
    bridge._relaunchFailed?.({ version: '0.31.0', message: 'denied' });

    expect(addNotice.mock.calls.map(([notice]) => notice.id)).toEqual([
      'update-downloaded',
      'update-checking',
      'update-stuck-hint',
      'relaunch-error-0.31.0',
    ]);
  });
});

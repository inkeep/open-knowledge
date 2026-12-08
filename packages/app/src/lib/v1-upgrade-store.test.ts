import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge, OkV1UpgradeSnapshot } from '@/lib/desktop-bridge-types';
import {
  applyV1UpgradeSnapshot,
  dismissV1UpgradeToast,
  getV1UpgradeState,
  installV1UpgradeBridge,
  openV1UpgradeDialog,
  resetV1UpgradeStoreForTests,
  setV1UpgradeDialogOpen,
  shouldShowV1AboutCard,
  shouldShowV1CornerToast,
  shouldShowV1HelpCallout,
  startV1UpgradeOptIn,
} from './v1-upgrade-store';

function makeSnapshot(overrides: Partial<OkV1UpgradeSnapshot> = {}): OkV1UpgradeSnapshot {
  return {
    availableVersion: '1.0.0',
    proactiveAllowed: true,
    toastDismissed: false,
    canInstallInApp: true,
    autoInstallOnAppQuit: true,
    phase: 'idle',
    progressPercent: null,
    errorCode: null,
    hasGitProjects: false,
    manualDownloadUrl: 'https://openknowledge.com/download',
    migrationGuideUrl: 'https://openknowledge.ai/updates/v1-guide',
    releaseNotesUrl: 'https://openknowledge.ai/updates/v1-notes',
    ...overrides,
  };
}

afterEach(() => {
  resetV1UpgradeStoreForTests();
});

describe('v1 upgrade visibility predicates', () => {
  test.for([
    { state: '1.0 is unknown', overrides: { availableVersion: null }, card: false, help: false },
    { state: 'the card is up', overrides: {}, card: true, help: false },
    {
      state: 'the card was dismissed',
      overrides: { toastDismissed: true },
      card: false,
      help: true,
    },
    {
      state: 'automatic updates are off',
      overrides: { proactiveAllowed: false },
      card: false,
      help: true,
    },
    {
      state: '1.0 has downloaded with automatic updates off',
      overrides: { proactiveAllowed: false, phase: 'ready' },
      card: false,
      help: true,
    },
    {
      state: 'a download failed',
      overrides: { phase: 'error', errorCode: 'download-failed' },
      card: true,
      help: false,
    },
  ] as const)(
    'when $state, the Help row shows exactly when 1.0 is known and the card is not, or the window shows no corner cards',
    ({ overrides, card, help }) => {
      const s = makeSnapshot(overrides);
      expect(shouldShowV1CornerToast(s)).toBe(card);
      expect(shouldShowV1HelpCallout(s, { windowShowsCornerCard: true })).toBe(help);
      expect(shouldShowV1HelpCallout(s, { windowShowsCornerCard: false })).toBe(
        s.availableVersion !== null,
      );
      expect(shouldShowV1AboutCard(s)).toBe(s.availableVersion !== null);
    },
  );

  test('no surface shows before a snapshot arrives', () => {
    expect(shouldShowV1CornerToast(null)).toBe(false);
    expect(shouldShowV1HelpCallout(null, { windowShowsCornerCard: true })).toBe(false);
    expect(shouldShowV1HelpCallout(null, { windowShowsCornerCard: false })).toBe(false);
    expect(shouldShowV1AboutCard(null)).toBe(false);
  });
});

describe('v1 upgrade store bridge wiring', () => {
  test('hydrates from state.query, updates on live push, and forwards dismiss + opt-in actions', async () => {
    const initial = makeSnapshot({ availableVersion: null });
    const live = makeSnapshot({ availableVersion: '1.0.0' });
    let onChanged: ((next: OkV1UpgradeSnapshot) => void) | null = null;
    const dismissV1Toast = vi.fn(async () => {});
    const optInV1Upgrade = vi.fn(async () => ({ ok: true as const }));

    const bridge = {
      state: {
        query: vi.fn(async () => ({
          channel: 'latest' as const,
          schemaIncompatibility: null,
          v1Upgrade: initial,
        })),
      },
      onV1UpgradeChanged: (cb: (next: OkV1UpgradeSnapshot) => void) => {
        onChanged = cb;
        return () => {
          onChanged = null;
        };
      },
      onUpdateManualCheck: () => () => {},
      onV1UpgradeDialogRequested: () => () => {},
      update: {
        dismissV1Toast,
        optInV1Upgrade,
      },
    } as unknown as OkDesktopBridge;

    const dispose = installV1UpgradeBridge(bridge);
    await Promise.resolve();
    expect(getV1UpgradeState().snapshot).toEqual(initial);

    onChanged?.(live);
    expect(getV1UpgradeState().snapshot).toEqual(live);

    openV1UpgradeDialog();
    expect(getV1UpgradeState().dialogOpen).toBe(true);
    expect(getV1UpgradeState().dialogEverOpened).toBe(true);
    setV1UpgradeDialogOpen(false);
    expect(getV1UpgradeState().dialogOpen).toBe(false);
    expect(getV1UpgradeState().dialogEverOpened).toBe(true);

    dismissV1UpgradeToast(bridge);
    expect(getV1UpgradeState().snapshot?.toastDismissed).toBe(true);
    expect(dismissV1Toast).toHaveBeenCalledTimes(1);

    await expect(startV1UpgradeOptIn(bridge)).resolves.toEqual({ ok: true });
    expect(optInV1Upgrade).toHaveBeenCalledTimes(1);

    applyV1UpgradeSnapshot(null);
    expect(getV1UpgradeState().snapshot).toBeNull();
    dispose();
  });
});

describe('a desktop request to open the 1.0 dialog', () => {
  function installWithRequestChannel(snapshot: OkV1UpgradeSnapshot) {
    const requestListeners = new Set<() => void>();
    const bridge = {
      state: {
        query: async () => ({
          channel: 'latest' as const,
          schemaIncompatibility: null,
          v1Upgrade: snapshot,
        }),
      },
      onV1UpgradeChanged: () => () => {},
      onUpdateManualCheck: () => () => {},
      onV1UpgradeDialogRequested: (cb: () => void) => {
        requestListeners.add(cb);
        return () => {
          requestListeners.delete(cb);
        };
      },
    } as unknown as OkDesktopBridge;
    const dispose = installV1UpgradeBridge(bridge);
    const request = () => {
      for (const listener of requestListeners) listener();
    };
    return { dispose, request };
  }

  test('opens the dialog in a window where 1.0 is known, over the snapshot it is in', async () => {
    const downloading = makeSnapshot({ phase: 'downloading', progressPercent: 40 });
    const { dispose, request } = installWithRequestChannel(downloading);
    await vi.waitFor(() => expect(getV1UpgradeState().snapshot).toEqual(downloading));
    expect(getV1UpgradeState().dialogOpen).toBe(false);

    request();

    expect(getV1UpgradeState().dialogOpen).toBe(true);
    expect(getV1UpgradeState().snapshot).toEqual(downloading);
    dispose();
  });

  test('a request while the dialog is already open leaves the one dialog open', async () => {
    const known = makeSnapshot();
    const { dispose, request } = installWithRequestChannel(known);
    await vi.waitFor(() => expect(getV1UpgradeState().snapshot).toEqual(known));
    openV1UpgradeDialog();
    expect(getV1UpgradeState().dialogOpen).toBe(true);

    request();

    expect(getV1UpgradeState().dialogOpen).toBe(true);
    dispose();
  });
});

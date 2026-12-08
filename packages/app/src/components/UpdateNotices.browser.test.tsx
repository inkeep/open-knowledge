import { act, cleanup, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkDesktopBridge, OkV1UpgradeSnapshot } from '@/lib/desktop-bridge-types';
import { SUBSCRIBE_CARD_STORAGE_KEY, subscribeCardStore } from '@/lib/subscribe-card-store';
import {
  getNoticesSnapshot,
  installUpdateNoticesBridge,
  resetUpdateNoticesStoreForTests,
} from '@/lib/update-notices-store';
import { applyV1UpgradeSnapshot, resetV1UpgradeStoreForTests } from '@/lib/v1-upgrade-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';

vi.mock('@inkeep/open-knowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => null,
}));

function oneAvailable(): OkV1UpgradeSnapshot {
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
  };
}

type WhatsNew = (info: { version: string; releaseUrl: string }) => void;

function installDesktopBridge() {
  let sendWhatsNew: WhatsNew | undefined;
  const subscription = () => () => {};
  const dismissWhatsNew = vi.fn(async (_version: string) => {});
  const dismissV1Toast = vi.fn(async () => {});
  const bridge = {
    onUpdateDownloaded: subscription,
    onUpdateRelaunching: subscription,
    onUpdateFetchingLatest: subscription,
    onUpdateRelaunchFailed: subscription,
    onWhatsNew: (cb: WhatsNew) => {
      sendWhatsNew = cb;
      return () => {
        sendWhatsNew = undefined;
      };
    },
    onWhatsNewDismissed: subscription,
    onUpdateStuckHint: subscription,
    onUpdateManualCheck: subscription,
    update: { dismissWhatsNew, dismissV1Toast },
    shell: { openExternal: vi.fn(async (_url: string) => {}) },
    state: { query: async () => ({ channel: 'latest' as const, schemaIncompatibility: null }) },
  } as unknown as OkDesktopBridge;
  Object.defineProperty(window, 'okDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  installUpdateNoticesBridge();
  const whatsNewArrives = (version: string) => {
    if (!sendWhatsNew) throw new Error('the update notices store did not subscribe to whats-new');
    const deliver = sendWhatsNew;
    act(() => {
      deliver({ version, releaseUrl: `https://example.com/releases/${version}` });
    });
  };
  return { whatsNewArrives, dismissWhatsNew };
}

function postUpdateNoticeOnScreen(version: string): HTMLElement | null {
  return screen.queryByText(`Updated to Version ${version}`);
}

beforeAll(() => {
  localStorage.removeItem(SUBSCRIBE_CARD_STORAGE_KEY);
  subscribeCardStore.install();
});

afterAll(() => {
  localStorage.removeItem(SUBSCRIBE_CARD_STORAGE_KEY);
});

afterEach(() => {
  cleanup();
  resetUpdateNoticesStoreForTests();
  resetV1UpgradeStoreForTests();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

describe('the post-update notice yields to the 1.0 card in the corner', () => {
  test('a post-update event that arrives while the 1.0 card is up shows nothing, keeps the newsletter record, and stays gone after the card closes', async () => {
    const { whatsNewArrives, dismissWhatsNew } = installDesktopBridge();
    applyV1UpgradeSnapshot(oneAvailable());
    renderWithI18n(<CornerCardStack />);
    expect(screen.getByTestId('v1-upgrade-corner-toast').textContent).toContain(
      'OpenKnowledge 1.0 is here!',
    );
    const newsletterRecord = subscribeCardStore.getSnapshot().shownVersions;
    expect(newsletterRecord).not.toContain('0.40.0');

    whatsNewArrives('0.40.0');

    expect(screen.getByTestId('v1-upgrade-corner-toast')).not.toBeNull();
    expect(postUpdateNoticeOnScreen('0.40.0')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Stay in the loop' })).toBeNull();
    expect(dismissWhatsNew).toHaveBeenCalledExactlyOnceWith('0.40.0');
    expect(subscribeCardStore.getSnapshot().shownVersions).toEqual(newsletterRecord);

    await userEvent.click(screen.getByTestId('v1-upgrade-toast-close'));

    expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
    expect(postUpdateNoticeOnScreen('0.40.0')).toBeNull();
    expect(getNoticesSnapshot()).toEqual([]);
  });

  test.for([
    {
      form: 'the "Updated to Version" notice',
      version: '0.41.0',
      newsletterAlreadyShown: true,
      findNotice: () => screen.queryByTestId('update-notice-whats-new-0.41.0'),
    },
    {
      form: 'the combined "Stay in the loop" card',
      version: '0.42.0',
      newsletterAlreadyShown: false,
      findNotice: () => screen.queryByRole('region', { name: 'Stay in the loop' }),
    },
  ])(
    '$form, showing when the 1.0 card comes up, gives way to it and does not come back',
    async ({ version, newsletterAlreadyShown, findNotice }) => {
      const { whatsNewArrives, dismissWhatsNew } = installDesktopBridge();
      if (newsletterAlreadyShown) subscribeCardStore.recordShown(version);
      renderWithI18n(<CornerCardStack />);

      whatsNewArrives(version);

      const notice = findNotice();
      expect(notice?.textContent).toContain(`Updated to Version ${version}`);
      expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();

      act(() => {
        applyV1UpgradeSnapshot(oneAvailable());
      });

      expect(screen.getByTestId('v1-upgrade-corner-toast').textContent).toContain(
        'OpenKnowledge 1.0 is here!',
      );
      expect(findNotice()).toBeNull();
      expect(postUpdateNoticeOnScreen(version)).toBeNull();
      expect(dismissWhatsNew).toHaveBeenCalledWith(version);

      await userEvent.click(screen.getByTestId('v1-upgrade-toast-close'));

      expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
      expect(findNotice()).toBeNull();
      expect(postUpdateNoticeOnScreen(version)).toBeNull();
      expect(getNoticesSnapshot()).toEqual([]);
    },
  );

  test.for([
    { state: '1.0 is not published', snapshot: { ...oneAvailable(), availableVersion: null } },
    {
      state: 'automatic updates are off',
      snapshot: { ...oneAvailable(), proactiveAllowed: false },
    },
    { state: 'the 1.0 card was declined', snapshot: { ...oneAvailable(), toastDismissed: true } },
    {
      state: '1.0 has downloaded',
      snapshot: { ...oneAvailable(), phase: 'ready' as const, progressPercent: 100 },
    },
  ])(
    'the "Updated to Version" notice stays when 1.0 news arrives that brings no 1.0 card: $state',
    ({ snapshot }) => {
      const { whatsNewArrives, dismissWhatsNew } = installDesktopBridge();
      subscribeCardStore.recordShown('0.41.0');
      renderWithI18n(<CornerCardStack />);
      whatsNewArrives('0.41.0');
      expect(postUpdateNoticeOnScreen('0.41.0')).not.toBeNull();

      act(() => {
        applyV1UpgradeSnapshot(snapshot);
      });

      expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
      expect(postUpdateNoticeOnScreen('0.41.0')).not.toBeNull();
      expect(dismissWhatsNew).not.toHaveBeenCalled();
    },
  );
});

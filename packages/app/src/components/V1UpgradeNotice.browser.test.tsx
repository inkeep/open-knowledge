import type { SupportedLocale } from '@inkeep/open-knowledge-core/i18n/locales';
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import type {
  OkDesktopBridge,
  OkV1UpgradeOptInResult,
  OkV1UpgradeSnapshot,
} from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { applyLanguageToDom, LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import {
  applyV1UpgradeSnapshot,
  getV1UpgradeState,
  openV1UpgradeDialog,
  resetV1UpgradeStoreForTests,
} from '@/lib/v1-upgrade-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CornerCardStack } from './CornerCardStack';
import { HelpPopover } from './HelpPopover';
import {
  V1UpgradeAboutCard,
  V1UpgradeCornerToast,
  V1UpgradeDialogHost,
  V1UpgradeHelpCallout,
  V1UpgradeReadyNotice,
} from './V1UpgradeNotice';

vi.mock('@inkeep/open-knowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => null,
}));

const noop = () => {};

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

function installMockBridge({ singleFile = false }: { readonly singleFile?: boolean } = {}) {
  const openExternal = vi.fn(async (_url: string) => {});
  const dismissV1Toast = vi.fn(async () => {});
  const optInV1Upgrade = vi.fn(async (): Promise<OkV1UpgradeOptInResult> => ({ ok: true }));
  const relaunchNow = vi.fn(async () => {});
  const bridge = {
    config: { singleFile },
    shell: { openExternal },
    update: { dismissV1Toast, optInV1Upgrade, relaunchNow },
    state: { query: async () => ({ channel: 'latest' as const, schemaIncompatibility: null }) },
  } as unknown as OkDesktopBridge;
  Object.defineProperty(window, 'okDesktop', {
    value: bridge,
    configurable: true,
    writable: true,
  });
  return { openExternal, dismissV1Toast, optInV1Upgrade, relaunchNow };
}

afterEach(() => {
  cleanup();
  resetV1UpgradeStoreForTests();
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
});

async function showIn(locale: SupportedLocale, dir: 'ltr' | 'rtl') {
  const previousLocale = i18n.locale;
  const { lang: previousLang, dir: previousDir } = document.documentElement;
  onTestFinished(() => {
    i18n.activate(previousLocale);
    document.documentElement.lang = previousLang;
    document.documentElement.dir = previousDir;
    localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  });
  await dynamicActivate(locale);
  applyLanguageToDom({ preference: locale, locale });
  expect(document.documentElement.dir).toBe(dir);
}

describe('V1UpgradeNotice Option D flow', () => {
  test('closing the corner card hands the notice to the help menu callout', async () => {
    const { dismissV1Toast } = installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderWithI18n(
      <div>
        <V1UpgradeHelpCallout onBeforeOpen={noop} />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </div>,
    );

    const card = screen.getByTestId('v1-upgrade-corner-toast');
    expect(card.textContent).toContain('OpenKnowledge 1.0 is here!');
    expect(screen.getByTestId('v1-upgrade-toast-review').textContent).toContain('Upgrade to 1.0');
    expect(screen.queryByTestId('v1-upgrade-help-callout')).toBeNull();

    await userEvent.click(screen.getByTestId('v1-upgrade-toast-close'));

    expect(dismissV1Toast).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();
    expect(screen.getByTestId('v1-upgrade-help-callout').textContent).toContain('Upgrade to 1.0');
  });

  test('the help menu callout opens the dialog and returns focus to the help button on close', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot({ toastDismissed: true }));

    renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
        <V1UpgradeDialogHost />
      </TooltipProvider>,
    );

    const helpTrigger = screen.getByRole('button', { name: 'Resources' });
    await userEvent.click(helpTrigger);
    await userEvent.click(await screen.findByTestId('v1-upgrade-help-callout'));

    expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-help-callout')).toBeNull());

    await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(helpTrigger));
  });

  test('starts the upgrade from the dialog, follows it through download and restart, and recovers from relaunch-failed', async () => {
    const { openExternal, optInV1Upgrade, relaunchNow } = installMockBridge();
    applyV1UpgradeSnapshot(
      makeSnapshot({
        hasGitProjects: true,
      }),
    );

    renderWithI18n(
      <div>
        <V1UpgradeHelpCallout onBeforeOpen={noop} />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </div>,
    );

    const toastReviewButton = screen.getByTestId('v1-upgrade-toast-review');
    toastReviewButton.focus();
    await userEvent.click(toastReviewButton);
    const dialog = await screen.findByTestId('v1-upgrade-dialog');
    expect(dialog.textContent).toContain('Migration at a glance');
    expect(optInV1Upgrade).not.toHaveBeenCalled();

    expect(screen.queryByTestId('v1-upgrade-release-notes')).toBeNull();
    await userEvent.click(screen.getByTestId('v1-upgrade-migration-guide'));
    expect(openExternal).toHaveBeenCalledWith('https://openknowledge.ai/updates/v1-guide');

    const primary = screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement;
    expect(primary.textContent).toContain('Upgrade now');
    expect(primary.disabled).toBe(false);
    expect(primary.getAttribute('aria-describedby')).toBeNull();

    await userEvent.click(primary);
    expect(optInV1Upgrade).toHaveBeenCalledTimes(1);

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({
          phase: 'downloading',
          progressPercent: 64,
        }),
      );
    });
    expect(screen.getByTestId('v1-upgrade-progress').textContent).toContain('64%');
    expect(screen.getByRole('progressbar').getAttribute('aria-labelledby')).toBe(
      'v1-upgrade-progress-label',
    );
    expect(screen.getByTestId('v1-upgrade-live-status').textContent).toContain(
      'Downloading OpenKnowledge 1.0',
    );

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({
          phase: 'ready',
          progressPercent: 100,
        }),
      );
    });
    expect(screen.getByTestId('v1-upgrade-ready').textContent).toContain('next time you quit');
    expect(screen.getByTestId('v1-upgrade-help-callout').textContent).toContain(
      'Restart to get started',
    );

    await userEvent.click(screen.getByTestId('v1-upgrade-primary'));
    expect(relaunchNow).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({
          proactiveAllowed: false,
          phase: 'ready',
          progressPercent: 100,
        }),
      );
    });
    expect((screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({
          phase: 'error',
          errorCode: 'relaunch-failed',
        }),
      );
    });
    expect(screen.getByTestId('v1-upgrade-error').textContent).toContain(
      "Couldn't restart to install OpenKnowledge 1.0",
    );
    expect((screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement).disabled).toBe(false);

    await userEvent.click(screen.getByTestId('v1-upgrade-primary'));
    expect(relaunchNow).toHaveBeenCalledTimes(2);
    expect(optInV1Upgrade).toHaveBeenCalledTimes(1);

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({
          phase: 'error',
          errorCode: 'already-staged',
        }),
      );
    });
    expect(screen.queryByTestId('v1-upgrade-primary')).toBeNull();

    await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('v1-upgrade-toast-review')),
    );
  });

  test('restores focus to the surviving About card when the opener unmounts while the dialog is open', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </div>,
    );

    const toastReviewButton = screen.getByTestId('v1-upgrade-toast-review');
    toastReviewButton.focus();
    await userEvent.click(toastReviewButton);
    expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();

    act(() => {
      applyV1UpgradeSnapshot(makeSnapshot({ toastDismissed: true }));
    });
    expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();

    await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('v1-upgrade-about-review')),
    );
  });

  test('prefers the help button over the About card when the opener unmounts while the dialog is open', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
        <V1UpgradeAboutCard />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </TooltipProvider>,
    );

    const toastReviewButton = screen.getByTestId('v1-upgrade-toast-review');
    toastReviewButton.focus();
    await userEvent.click(toastReviewButton);
    expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();

    act(() => {
      applyV1UpgradeSnapshot(makeSnapshot({ toastDismissed: true }));
    });

    await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('help-popover-trigger')),
    );
  });
});

describe('V1UpgradeReadyNotice', () => {
  test('shows in the corner stack once 1.0 is ready, even without proactive surfaces, and hides while the dialog is open', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderWithI18n(
      <div>
        <CornerCardStack />
        <V1UpgradeDialogHost />
      </div>,
    );

    expect(screen.queryByTestId('v1-upgrade-ready-notice')).toBeNull();

    act(() => {
      applyV1UpgradeSnapshot(
        makeSnapshot({ proactiveAllowed: false, phase: 'ready', progressPercent: 100 }),
      );
    });
    const notice = screen.getByTestId('v1-upgrade-ready-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toBe('OpenKnowledge 1.0 is downloaded.Restart to get started');
    expect(screen.getByTestId('v1-upgrade-ready-notice-restart').textContent).toBe(
      'Restart to get started',
    );
    expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(screen.queryByTestId('v1-upgrade-ready-notice')).toBeNull();
  });

  test('hides while the v1 dialog shows its own ready state', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'downloading', progressPercent: 40 }));

    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeReadyNotice />
        <V1UpgradeDialogHost />
      </div>,
    );

    await userEvent.click(screen.getByTestId('v1-upgrade-about-review'));
    expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();

    act(() => {
      applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));
    });
    expect(screen.getByTestId('v1-upgrade-ready')).not.toBeNull();
    expect(screen.queryByTestId('v1-upgrade-ready-notice')).toBeNull();

    await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
    await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
    expect(screen.getByTestId('v1-upgrade-ready-notice')).not.toBeNull();
  });

  test('Restart relaunches directly and stays disabled while the relaunch is in flight', async () => {
    const { relaunchNow } = installMockBridge();
    const pending = Promise.withResolvers<void>();
    relaunchNow.mockImplementationOnce(() => pending.promise);
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));

    renderWithI18n(<V1UpgradeReadyNotice />);

    const restart = screen.getByTestId('v1-upgrade-ready-notice-restart') as HTMLButtonElement;
    await userEvent.click(restart);
    expect(relaunchNow).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(restart.disabled).toBe(true));

    await act(async () => {
      pending.resolve();
    });
    expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull();
  });

  test('a failed relaunch opens the v1 dialog', async () => {
    const { relaunchNow } = installMockBridge();
    relaunchNow.mockRejectedValueOnce(new Error('relaunch refused'));
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderWithI18n(
      <div>
        <V1UpgradeReadyNotice />
        <V1UpgradeDialogHost />
      </div>,
    );

    await userEvent.click(screen.getByTestId('v1-upgrade-ready-notice-restart'));
    expect(relaunchNow).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('V1Upgrade Help row and Settings card once 1.0 has downloaded', () => {
  const READY = { phase: 'ready', progressPercent: 100 } as const;

  async function showHelpRow() {
    renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
        <V1UpgradeDialogHost />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByTestId('help-popover-trigger'));
    return screen.findByTestId('v1-upgrade-help-callout');
  }

  async function showSettingsCard() {
    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeDialogHost />
      </div>,
    );
    return screen.getByTestId('v1-upgrade-about-review');
  }

  const surfaces = [
    { surface: 'the Help row', show: showHelpRow },
    { surface: 'the Settings card', show: showSettingsCard },
  ] as const;

  test.for(surfaces)('$surface restarts directly without opening the dialog', async ({ show }) => {
    const { relaunchNow } = installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot(READY));

    const row = await show();
    expect(row.textContent).toBe('Restart to get started');

    await userEvent.click(row);

    expect(relaunchNow).toHaveBeenCalledTimes(1);
    expect(getV1UpgradeState().dialogOpen).toBe(false);
  });

  test.for(surfaces)(
    '$surface stays disabled, with a spinner, while the restart is in flight',
    async ({ show }) => {
      const { relaunchNow } = installMockBridge();
      const pending = Promise.withResolvers<void>();
      relaunchNow.mockImplementationOnce(() => pending.promise);
      applyV1UpgradeSnapshot(makeSnapshot(READY));

      const row = (await show()) as HTMLButtonElement;
      expect(row.textContent).toBe('Restart to get started');
      expect(within(row).queryByRole('status', { hidden: true })).toBeNull();
      await userEvent.click(row);

      await vi.waitFor(() => expect(row.disabled).toBe(true));
      expect(within(row).queryByRole('status', { hidden: true })).not.toBeNull();
      expect(row.isConnected).toBe(true);
      expect(relaunchNow).toHaveBeenCalledTimes(1);
      expect(getV1UpgradeState().dialogOpen).toBe(false);

      await act(async () => {
        pending.resolve();
      });
      expect(row.disabled).toBe(true);
    },
  );

  test.for([
    { surface: 'the Help row', show: showHelpRow, returnsTo: 'help-popover-trigger' },
    { surface: 'the Settings card', show: showSettingsCard, returnsTo: 'v1-upgrade-about-review' },
  ])(
    'a refused restart from $surface opens the dialog, and closing it returns focus to $returnsTo',
    async ({ show, returnsTo }) => {
      const { relaunchNow } = installMockBridge();
      const refused = Promise.withResolvers<void>();
      relaunchNow.mockImplementationOnce(() => refused.promise);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      applyV1UpgradeSnapshot(makeSnapshot(READY));

      const row = (await show()) as HTMLButtonElement;
      await userEvent.click(row);
      await vi.waitFor(() => expect(row.disabled).toBe(true));
      refused.reject(new Error('relaunch refused'));

      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
      expect(relaunchNow).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('v1-upgrade-primary').textContent).toContain(
        'Restart & Install 1.0',
      );

      await userEvent.click(screen.getByTestId('v1-upgrade-cancel'));
      await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(screen.getByTestId(returnsTo)));
    },
  );

  test.for(surfaces)(
    'before the download, $surface offers the upgrade and opens the dialog',
    async ({ show }) => {
      const { relaunchNow } = installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot({ toastDismissed: true }));

      const row = await show();
      expect(row.textContent).toBe('Upgrade to 1.0Learn more');

      await userEvent.click(row);

      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
      expect(relaunchNow).not.toHaveBeenCalled();
    },
  );
});

describe("V1Upgrade Help row at the Help menu's own width", () => {
  let stylesheet: HTMLStyleElement | undefined;

  beforeAll(async () => {
    stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
  });

  afterAll(() => {
    stylesheet?.remove();
  });

  function renderedLineCount(element: Element) {
    const range = document.createRange();
    const lineTops = new Set<number>();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0) lineTops.add(Math.round(rect.top));
      }
    }
    return lineTops.size;
  }

  test('in English, once 1.0 has downloaded, the row reads on one line', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));
    renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByTestId('help-popover-trigger'));
    const helpMenu = await screen.findByRole('dialog', { name: 'Resources' });
    const row = within(helpMenu).getByTestId('v1-upgrade-help-callout');
    await document.fonts.ready;

    expect(getComputedStyle(row).display).toBe('inline-flex');
    expect(row.textContent).toBe('Restart to get started');
    expect(renderedLineCount(row)).toBe(1);
  });
});

describe('V1Upgrade Help row in a single-file window, which shows no corner cards', () => {
  test.for([
    {
      window: 'a single-file window',
      singleFile: true,
      overrides: {},
      help: true,
    },
    {
      window: 'a single-file window before 1.0 is known',
      singleFile: true,
      overrides: { availableVersion: null },
      help: false,
    },
    {
      window: 'a project window',
      singleFile: false,
      overrides: {},
      help: false,
    },
  ] as const)(
    'while the card counts as up, the Help menu in $window offers 1.0 only where no card can show it',
    async ({ singleFile, overrides, help }) => {
      installMockBridge({ singleFile });
      applyV1UpgradeSnapshot(makeSnapshot(overrides));

      renderWithI18n(
        <TooltipProvider>
          <SingleFileModeProvider>
            <HelpPopover />
            <V1UpgradeDialogHost />
          </SingleFileModeProvider>
        </TooltipProvider>,
      );
      await userEvent.click(screen.getByTestId('help-popover-trigger'));
      const helpMenu = await screen.findByRole('dialog', { name: 'Resources' });
      const row = within(helpMenu).queryByTestId('v1-upgrade-help-callout');

      expect(row !== null).toBe(help);
      if (!row) return;
      expect(row.textContent).toBe('Upgrade to 1.0Learn more');
      await userEvent.click(row);
      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
    },
  );
});

describe('V1Upgrade restart controls after a late restart failure', () => {
  const downloaded = () =>
    makeSnapshot({ phase: 'ready', progressPercent: 100, toastDismissed: true });
  const restartFailed = () =>
    makeSnapshot({ phase: 'error', errorCode: 'relaunch-failed', toastDismissed: true });

  async function restartThatReturnsBeforeFailing(
    relaunchNow: ReturnType<typeof installMockBridge>['relaunchNow'],
    control: () => HTMLButtonElement,
  ) {
    const accepted = Promise.withResolvers<void>();
    relaunchNow.mockImplementationOnce(() => accepted.promise);
    await userEvent.click(control());
    await vi.waitFor(() => expect(control().disabled).toBe(true));
    await act(async () => {
      accepted.resolve();
    });
    expect(control().disabled).toBe(true);
    act(() => {
      applyV1UpgradeSnapshot(restartFailed());
    });
  }

  async function expectRelaunchFailedDialog() {
    const dialog = await screen.findByTestId('v1-upgrade-dialog');
    expect(within(dialog).getByTestId('v1-upgrade-error').textContent).toContain(
      "Couldn't restart to install OpenKnowledge 1.0.",
    );
    expect(within(dialog).getByTestId('v1-upgrade-primary').textContent).toContain(
      'Restart & Install 1.0',
    );
  }

  test('the Settings card comes back and opens the relaunch-failed dialog', async () => {
    const { relaunchNow } = installMockBridge();
    applyV1UpgradeSnapshot(downloaded());
    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeDialogHost />
      </div>,
    );
    const card = () => screen.getByTestId('v1-upgrade-about-review') as HTMLButtonElement;

    await restartThatReturnsBeforeFailing(relaunchNow, card);

    expect(card().disabled).toBe(false);
    await userEvent.click(card());
    await expectRelaunchFailedDialog();
    expect(relaunchNow).toHaveBeenCalledTimes(1);
  });

  test('the Help row, with the menu still open, comes back and opens the relaunch-failed dialog', async () => {
    const { relaunchNow } = installMockBridge();
    applyV1UpgradeSnapshot(downloaded());
    renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
        <V1UpgradeDialogHost />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByTestId('help-popover-trigger'));
    await screen.findByTestId('v1-upgrade-help-callout');
    const row = () => screen.getByTestId('v1-upgrade-help-callout') as HTMLButtonElement;

    await restartThatReturnsBeforeFailing(relaunchNow, row);

    expect(row().disabled).toBe(false);
    await userEvent.click(row());
    await expectRelaunchFailedDialog();
    expect(relaunchNow).toHaveBeenCalledTimes(1);
  });
});

describe('V1UpgradeDialog manual download', () => {
  const MANUAL_DOWNLOAD_URL = 'https://openknowledge.com/download';

  test('"Download 1.0" opens the manual download address when 1.0 cannot install in the app', async () => {
    const { openExternal } = installMockBridge();
    applyV1UpgradeSnapshot(
      makeSnapshot({ canInstallInApp: false, manualDownloadUrl: MANUAL_DOWNLOAD_URL }),
    );

    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeDialogHost />
      </div>,
    );

    await userEvent.click(screen.getByTestId('v1-upgrade-about-review'));
    const primary = await screen.findByTestId('v1-upgrade-primary');
    expect(primary.textContent).toContain('Download 1.0');

    await userEvent.click(primary);
    expect(openExternal).toHaveBeenCalledWith(MANUAL_DOWNLOAD_URL);
  });

  test('"Download manually" in the error panel opens the manual download address', async () => {
    const { openExternal } = installMockBridge();
    applyV1UpgradeSnapshot(
      makeSnapshot({
        phase: 'error',
        errorCode: 'download-failed',
        manualDownloadUrl: MANUAL_DOWNLOAD_URL,
      }),
    );

    renderWithI18n(
      <div>
        <V1UpgradeAboutCard />
        <V1UpgradeDialogHost />
      </div>,
    );

    await userEvent.click(screen.getByTestId('v1-upgrade-about-review'));
    const manualDownload = await screen.findByTestId('v1-upgrade-manual-download');
    expect(manualDownload.textContent).toContain('Download manually');

    await userEvent.click(manualDownload);
    expect(openExternal).toHaveBeenCalledWith(MANUAL_DOWNLOAD_URL);
  });
});

describe('V1Upgrade copy', () => {
  function renderCardAndDialog() {
    return renderWithI18n(
      <div>
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </div>,
    );
  }

  async function openDialogFromCard() {
    await userEvent.click(screen.getByTestId('v1-upgrade-toast-review'));
    return screen.findByTestId('v1-upgrade-dialog');
  }

  function migrationRows() {
    const section = screen.getByRole('region', { name: 'Migration at a glance' });
    return within(section)
      .getAllByRole('listitem')
      .map((row) => Array.from(row.querySelectorAll('p'), (line) => line.textContent));
  }

  async function openDialog() {
    act(() => {
      openV1UpgradeDialog();
    });
    return screen.findByTestId('v1-upgrade-dialog');
  }

  test('the corner card announces 1.0 with its three benefits and an upgrade button', () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderWithI18n(<CornerCardStack />);

    const corner = screen.getByRole('region', { name: 'Updates and feedback' });
    const card = within(corner).getByTestId('v1-upgrade-corner-toast');
    expect(card.querySelector('h2')?.textContent).toBe('OpenKnowledge 1.0 is here!');
    expect(Array.from(card.querySelectorAll('li'), (item) => item.textContent)).toEqual([
      'Live collaboration',
      'Cloud storage',
      'Team management',
    ]);
    expect(screen.getByTestId('v1-upgrade-toast-review').textContent).toBe('Upgrade to 1.0');
    expect(
      within(card).getByRole('button', { name: 'Dismiss OpenKnowledge 1.0 notice' }),
    ).not.toBeNull();
  });

  test('the dialog opens on its header and offers "Upgrade now" or "Not now"', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderCardAndDialog();
    const dialog = await openDialogFromCard();

    expect(
      screen.getByRole('dialog', { name: 'OpenKnowledge 1.0 Built for you, ready for your team.' }),
    ).toBe(dialog);
    expect(within(dialog).getByText('OpenKnowledge 1.0', { exact: true })).not.toBeNull();
    expect(screen.getByTestId('v1-upgrade-primary').textContent).toBe('Upgrade now');
    expect(screen.getByTestId('v1-upgrade-cancel').textContent).toBe('Not now');
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBe(
      screen.getByTestId('v1-upgrade-close'),
    );
  });

  test.for([
    {
      state: 'checking',
      overrides: { phase: 'checking' },
      label: 'Checking OpenKnowledge 1.0',
      percent: '',
    },
    {
      state: 'downloading',
      overrides: { phase: 'downloading', progressPercent: 64 },
      label: 'Downloading OpenKnowledge 1.0',
      percent: '64%',
    },
  ] as const)(
    'while $state, the footer reads "$label" and the dialog can only close',
    async ({ overrides, label, percent }) => {
      installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot(overrides));

      renderCardAndDialog();
      await openDialog();

      expect(screen.getByRole('progressbar', { name: label })).not.toBeNull();
      expect(screen.getByTestId('v1-upgrade-progress').textContent).toBe(`${label}${percent}`);
      const primary = screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement;
      expect(primary.textContent).toBe('Downloading');
      expect(primary.disabled).toBe(true);
      expect(screen.getByTestId('v1-upgrade-cancel').textContent).toBe('Close');
      expect(screen.getByTestId('v1-upgrade-live-status').textContent).toBe(
        'Downloading OpenKnowledge 1.0',
      );
    },
  );

  test.for([
    {
      state: 'quitting also installs it',
      autoInstallOnAppQuit: true,
      message:
        'OpenKnowledge 1.0 is downloaded. It installs when you restart now or the next time you quit.',
    },
    {
      state: 'it needs an explicit restart',
      autoInstallOnAppQuit: false,
      message: 'OpenKnowledge 1.0 is downloaded and ready to install.',
    },
  ] as const)(
    'once 1.0 has downloaded and $state, the dialog says so and offers "Restart & Install 1.0"',
    async ({ autoInstallOnAppQuit, message }) => {
      installMockBridge();
      applyV1UpgradeSnapshot(
        makeSnapshot({ phase: 'ready', progressPercent: 100, autoInstallOnAppQuit }),
      );

      renderCardAndDialog();
      await openDialog();

      expect(screen.getByTestId('v1-upgrade-ready').textContent).toBe(message);
      expect(screen.getByTestId('v1-upgrade-live-status').textContent).toBe(
        'OpenKnowledge 1.0 is downloaded and ready to install.',
      );
      expect(screen.getByTestId('v1-upgrade-primary').textContent).toBe('Restart & Install 1.0');
      expect(screen.getByTestId('v1-upgrade-cancel').textContent).toBe('Close');
    },
  );

  test('while the restart into 1.0 is under way, the primary button reads "Restarting"', async () => {
    const { relaunchNow } = installMockBridge();
    relaunchNow.mockImplementationOnce(() => new Promise<void>(() => {}));
    applyV1UpgradeSnapshot(makeSnapshot({ phase: 'ready', progressPercent: 100 }));

    renderCardAndDialog();
    await openDialog();
    const primary = screen.getByTestId('v1-upgrade-primary') as HTMLButtonElement;
    expect(primary.textContent).toBe('Restart & Install 1.0');

    await userEvent.click(primary);

    await vi.waitFor(() => expect(primary.textContent).toBe('Restarting'));
    expect(primary.disabled).toBe(true);
  });

  type Bridge = ReturnType<typeof installMockBridge>;

  const fromSnapshot = (errorCode: NonNullable<OkV1UpgradeSnapshot['errorCode']>) => ({
    snapshot: { phase: 'error', errorCode } as const,
    reach: async (_bridge: Bridge) => {},
  });

  const fromUpgradeNow = (answer: (bridge: Bridge) => void) => ({
    snapshot: {},
    reach: async (bridge: Bridge) => {
      answer(bridge);
      await userEvent.click(screen.getByTestId('v1-upgrade-primary'));
    },
  });

  test.for([
    {
      error: 'another check is running',
      ...fromUpgradeNow(({ optInV1Upgrade }) => {
        optInV1Upgrade.mockResolvedValueOnce({ ok: false, reason: 'busy' });
      }),
      message: 'Another update check is already running. Try again in a moment.',
      footer: {},
    },
    {
      error: 'in-app download is unavailable',
      ...fromSnapshot('not-available'),
      message: 'OpenKnowledge 1.0 is currently unavailable for in-app download.',
      footer: {},
    },
    {
      error: 'the download could not start',
      ...fromUpgradeNow(({ optInV1Upgrade }) => {
        optInV1Upgrade.mockRejectedValueOnce(new Error('opt-in refused'));
      }),
      message: "Couldn't start the 1.0 download.",
      footer: {},
    },
    {
      error: 'the update service offered a different build',
      ...fromSnapshot('feed-mismatch'),
      message:
        'The update feed did not offer a matching OpenKnowledge 1.0 build, so nothing was installed. Download it manually from openknowledge.com/download.',
      footer: {},
    },
    {
      error: 'another update is waiting for a restart',
      ...fromSnapshot('already-staged'),
      message: 'Another update is already ready to install. Restart first, then upgrade to 1.0.',
      footer: { primary: null, secondary: 'Close' },
    },
    {
      error: 'the download failed',
      ...fromSnapshot('download-failed'),
      message: "Couldn't download OpenKnowledge 1.0. Try again or download it manually.",
      footer: { primary: 'Retry' },
    },
    {
      error: 'the restart failed',
      ...fromSnapshot('relaunch-failed'),
      message:
        "Couldn't restart to install OpenKnowledge 1.0. Download it manually or quit and reopen the app.",
      footer: { primary: 'Restart & Install 1.0' },
    },
    {
      error: 'the check timed out',
      ...fromSnapshot('timeout'),
      message: 'Timed out checking for OpenKnowledge 1.0. Try again or download it manually.',
      footer: { primary: 'Retry' },
    },
  ] as const)(
    'when $error, the dialog explains it and offers "Download manually"',
    async ({ snapshot, reach, message, footer }) => {
      const bridge = installMockBridge();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      onTestFinished(() => warn.mockRestore());
      applyV1UpgradeSnapshot(makeSnapshot(snapshot));

      renderCardAndDialog();
      await openDialog();
      await reach(bridge);

      const panel = await screen.findByRole('alert');
      expect(screen.getAllByRole('alert')).toEqual([panel]);
      expect(within(panel).getByText(message, { exact: true })).not.toBeNull();
      expect(within(panel).getByRole('button', { name: 'Download manually' })).not.toBeNull();
      expect(screen.getByRole('button', { name: 'What you need to know' })).not.toBeNull();
      if ('primary' in footer) {
        expect(screen.queryByTestId('v1-upgrade-primary')?.textContent ?? null).toBe(
          footer.primary,
        );
      }
      if ('secondary' in footer) {
        expect(screen.getByTestId('v1-upgrade-cancel').textContent).toBe(footer.secondary);
      }
    },
  );

  test('the dialog walks through the migration, with the Git detail only for Git projects', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot({ hasGitProjects: false }));

    renderCardAndDialog();
    await openDialogFromCard();

    expect(migrationRows()).toEqual([
      [
        'Your files stay where they are',
        'An AI agent will help register your projects as 1.0 brains.',
      ],
      ['Settings start fresh', 'Set them again in the new app.'],
      ['Git sync is replaced by OpenKnowledge Cloud'],
      ['The CLI is renamed', 'ok becomes open-knowledge.'],
    ]);

    act(() => {
      applyV1UpgradeSnapshot(makeSnapshot({ hasGitProjects: true }));
    });

    expect(migrationRows()[2]).toEqual([
      'Git sync is replaced by OpenKnowledge Cloud',
      'New cloud brains also power real-time collaboration.',
    ]);
  });

  test('the guide link reads "What you need to know" and opens the migration guide', async () => {
    const { openExternal } = installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());

    renderCardAndDialog();
    await openDialogFromCard();

    await userEvent.click(screen.getByRole('button', { name: 'What you need to know' }));
    expect(openExternal).toHaveBeenCalledWith('https://openknowledge.ai/updates/v1-guide');
  });

  test('a 1.0 beta and a 1.0 release read the same', async () => {
    installMockBridge();

    async function readCopy(availableVersion: string) {
      resetV1UpgradeStoreForTests();
      applyV1UpgradeSnapshot(makeSnapshot({ availableVersion }));
      const view = renderCardAndDialog();
      const cardText = screen.getByTestId('v1-upgrade-corner-toast').textContent;
      const dialogText = (await openDialogFromCard()).textContent;
      view.unmount();
      return { cardText, dialogText };
    }

    const beta = await readCopy('1.0.0-beta.0');
    const stable = await readCopy('1.0.0');

    expect(beta.cardText).toContain('OpenKnowledge 1.0 is here!');
    expect(beta.dialogText).toContain('Migration at a glance');
    expect(beta).toEqual(stable);
  });
});

describe('V1Upgrade "Not now" declines, with the Help row and Settings card as ways back', () => {
  function renderCardAndDialog() {
    return renderWithI18n(
      <TooltipProvider>
        <HelpPopover />
        <V1UpgradeCornerToast />
        <V1UpgradeDialogHost />
      </TooltipProvider>,
    );
  }

  test.for([
    { state: 'the offer', overrides: {} },
    {
      state: 'a failed download',
      overrides: { phase: 'error', errorCode: 'download-failed' },
    },
  ] as const)(
    '"Not now" on $state records the decline and the card stays gone',
    async ({ overrides }) => {
      const { dismissV1Toast } = installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot(overrides));

      renderCardAndDialog();
      await userEvent.click(screen.getByTestId('v1-upgrade-toast-review'));
      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();

      await userEvent.click(screen.getByRole('button', { name: 'Not now' }));

      await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
      expect(dismissV1Toast).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('v1-upgrade-corner-toast')).toBeNull();

      await userEvent.click(screen.getByTestId('help-popover-trigger'));
      const helpMenu = await screen.findByRole('dialog', { name: 'Resources' });
      const wayBack = within(helpMenu).getByTestId('v1-upgrade-help-callout');
      expect(wayBack.textContent).toBe('Upgrade to 1.0Learn more');
      await userEvent.click(wayBack);
      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
      expect(dismissV1Toast).toHaveBeenCalledTimes(1);
    },
  );

  const closeWithX = () => userEvent.click(screen.getByTestId('v1-upgrade-close'));
  const closeWithEscape = () => userEvent.keyboard('{Escape}');
  const closeWithSecondary = async () => {
    const secondary = screen.getByTestId('v1-upgrade-cancel');
    expect(secondary.textContent).toBe('Close');
    await userEvent.click(secondary);
  };

  test.for([
    { way: "the dialog's ×", overrides: {}, close: closeWithX, cardStaysUp: true },
    { way: 'Escape', overrides: {}, close: closeWithEscape, cardStaysUp: true },
    {
      way: '"Close" while checking',
      overrides: { phase: 'checking' },
      close: closeWithSecondary,
      cardStaysUp: true,
    },
    {
      way: '"Close" while downloading',
      overrides: { phase: 'downloading', progressPercent: 40 },
      close: closeWithSecondary,
      cardStaysUp: true,
    },
    {
      way: '"Close" once downloaded',
      overrides: { phase: 'ready', progressPercent: 100 },
      close: closeWithSecondary,
      cardStaysUp: false,
    },
    {
      way: '"Close" while another update waits for a restart',
      overrides: { phase: 'error', errorCode: 'already-staged' },
      close: closeWithSecondary,
      cardStaysUp: true,
    },
  ] as const)(
    '$way closes the dialog without declining',
    async ({ overrides, close, cardStaysUp }) => {
      const { dismissV1Toast } = installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot());

      renderCardAndDialog();
      await userEvent.click(screen.getByTestId('v1-upgrade-toast-review'));
      expect(await screen.findByTestId('v1-upgrade-dialog')).not.toBeNull();
      act(() => {
        applyV1UpgradeSnapshot(makeSnapshot(overrides));
      });

      await close();

      await vi.waitFor(() => expect(screen.queryByTestId('v1-upgrade-dialog')).toBeNull());
      expect(dismissV1Toast).not.toHaveBeenCalled();
      expect(getV1UpgradeState().snapshot?.toastDismissed).toBe(false);
      expect(screen.queryByTestId('v1-upgrade-corner-toast') !== null).toBe(cardStaysUp);
    },
  );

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
      state: '1.0 has downloaded',
      overrides: { phase: 'ready', progressPercent: 100 },
      card: false,
      help: true,
    },
  ] as const)(
    'when $state, the Help menu offers 1.0 only where the card is not up',
    async ({ overrides, card, help }) => {
      installMockBridge();
      const snapshot = makeSnapshot(overrides);
      applyV1UpgradeSnapshot(snapshot);

      renderWithI18n(
        <TooltipProvider>
          <HelpPopover />
          <V1UpgradeCornerToast />
          <V1UpgradeAboutCard />
        </TooltipProvider>,
      );
      await userEvent.click(screen.getByTestId('help-popover-trigger'));
      const helpMenu = await screen.findByRole('dialog', { name: 'Resources' });

      expect(within(helpMenu).queryByTestId('v1-upgrade-help-callout') !== null).toBe(help);
      expect(screen.queryByTestId('v1-upgrade-corner-toast') !== null).toBe(card);
      expect(screen.queryByTestId('v1-upgrade-about-card') !== null).toBe(
        snapshot.availableVersion !== null,
      );
    },
  );
});

describe('V1Upgrade surfaces in a right-to-left language', () => {
  const LOCALES = [
    { locale: 'en', dir: 'ltr' },
    { locale: 'ar', dir: 'rtl' },
  ] as const;

  const GLYPH_TAIL_AND_TIP: Readonly<
    Record<string, readonly [[number, number], [number, number]]>
  > = {
    'lucide-arrow-right': [
      [5, 12],
      [19, 12],
    ],
    'lucide-arrow-up-right': [
      [7, 17],
      [17, 7],
    ],
  };

  let stylesheet: HTMLStyleElement | undefined;

  beforeAll(async () => {
    stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
  });

  afterAll(() => {
    stylesheet?.remove();
  });

  function textSpan(element: Element) {
    const range = document.createRange();
    const rects: DOMRect[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent?.trim()) continue;
      range.selectNodeContents(node);
      rects.push(...Array.from(range.getClientRects()).filter((rect) => rect.width > 0));
    }
    expect(rects.length).toBeGreaterThan(0);
    return {
      left: Math.min(...rects.map((rect) => rect.left)),
      right: Math.max(...rects.map((rect) => rect.right)),
    };
  }

  function dotFadeCenterX(title: HTMLElement) {
    for (let element = title.parentElement; element; element = element.parentElement) {
      const layer = Array.from(element.children).find(
        (child) =>
          child.getAttribute('aria-hidden') === 'true' &&
          getComputedStyle(child).maskImage !== 'none',
      );
      if (!layer) continue;
      const mask = getComputedStyle(layer).maskImage;
      const position = /\bat (-?[\d.]+)% /.exec(mask);
      if (!position) throw new Error(`no fade position in ${mask}`);
      const box = layer.getBoundingClientRect();
      return box.left + (Number(position[1]) / 100) * box.width;
    }
    throw new Error('no masked decoration around the title');
  }

  function horizontalHeading(arrow: SVGSVGElement) {
    const glyph = Object.entries(GLYPH_TAIL_AND_TIP).find(([name]) =>
      arrow.classList.contains(name),
    );
    if (!glyph) throw new Error(`no tail and tip known for ${arrow.getAttribute('class')}`);
    const toScreen = arrow.getScreenCTM();
    if (!toScreen) throw new Error('the arrow is not rendered');
    const [tail, tip] = glyph[1].map(([x, y]) => new DOMPoint(x, y).matrixTransform(toScreen));
    return Math.sign(tip.x - tail.x);
  }

  test.for(LOCALES)(
    "in $locale, the poster's dots fade behind the title",
    async ({ locale, dir }) => {
      await showIn(locale, dir);
      installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot());
      renderWithI18n(<V1UpgradeDialogHost />);
      act(() => {
        openV1UpgradeDialog();
      });
      const dialog = await screen.findByTestId('v1-upgrade-dialog');
      await document.fonts.ready;

      const title = within(dialog).getByRole('heading', { level: 2 });
      const titleSpan = textSpan(title);
      const fadeCenterX = dotFadeCenterX(title);

      expect(fadeCenterX).toBeGreaterThanOrEqual(titleSpan.left);
      expect(fadeCenterX).toBeLessThanOrEqual(titleSpan.right);
    },
  );

  const ARROWS = [
    {
      arrow: "the card's Upgrade to 1.0",
      overrides: {},
      testId: 'v1-upgrade-toast-review',
      inDialog: false,
    },
    {
      arrow: "the Settings card's Learn more",
      overrides: {},
      testId: 'v1-upgrade-about-review',
      inDialog: false,
    },
    {
      arrow: "the dialog's What you need to know",
      overrides: {},
      testId: 'v1-upgrade-migration-guide',
      inDialog: true,
    },
    {
      arrow: "the dialog's Download 1.0",
      overrides: { canInstallInApp: false },
      testId: 'v1-upgrade-primary',
      inDialog: true,
    },
    {
      arrow: "the dialog's Download manually",
      overrides: { phase: 'error', errorCode: 'download-failed' },
      testId: 'v1-upgrade-manual-download',
      inDialog: true,
    },
  ] as const;

  test.for(ARROWS.flatMap((site) => LOCALES.map((language) => ({ ...site, ...language }))))(
    'in $locale, $arrow arrow points away from its label, the way the line reads',
    async ({ locale, dir, overrides, testId, inDialog }) => {
      await showIn(locale, dir);
      installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot(overrides));
      renderWithI18n(
        <div>
          <V1UpgradeCornerToast />
          <V1UpgradeAboutCard />
          <V1UpgradeDialogHost />
        </div>,
      );
      if (inDialog) {
        act(() => {
          openV1UpgradeDialog();
        });
      }
      const control = await screen.findByTestId(testId);
      await document.fonts.ready;

      const arrow = control.querySelector('svg.lucide-arrow-right, svg.lucide-arrow-up-right');
      if (!(arrow instanceof SVGSVGElement) || !arrow.parentElement) {
        throw new Error(`no arrow in ${testId}`);
      }
      const label = textSpan(arrow.parentElement);
      const arrowBox = arrow.getBoundingClientRect();
      const awayFromLabel = Math.sign(
        (arrowBox.left + arrowBox.right) / 2 - (label.left + label.right) / 2,
      );

      expect(awayFromLabel).toBe(dir === 'rtl' ? -1 : 1);
      expect(horizontalHeading(arrow)).toBe(awayFromLabel);
    },
  );
});

describe('V1Upgrade dialog footer in languages with long labels', () => {
  let stylesheet: HTMLStyleElement | undefined;
  let initialViewport = { width: 0, height: 0 };

  beforeAll(async () => {
    stylesheet = document.createElement('style');
    stylesheet.textContent = await commands.buildAppStylesheet();
    document.head.append(stylesheet);
    initialViewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(920, 680);
  });

  afterAll(async () => {
    stylesheet?.remove();
    await page.viewport(initialViewport.width, initialViewport.height);
  });

  async function animationsSettled(element: Element) {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter(
          (animation) =>
            animation.timeline === document.timeline &&
            animation.effect?.getComputedTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished),
    );
  }

  const DOWNLOADED = { phase: 'ready', progressPercent: 100 } as const;

  test.for([
    { language: 'English', locale: 'en', dir: 'ltr', state: 'the offer', overrides: {}, rows: 1 },
    {
      language: 'English',
      locale: 'en',
      dir: 'ltr',
      state: '1.0 downloaded',
      overrides: DOWNLOADED,
      rows: 1,
    },
    { language: 'French', locale: 'fr', dir: 'ltr', state: 'the offer', overrides: {}, rows: 2 },
    {
      language: 'Urdu',
      locale: 'ur',
      dir: 'rtl',
      state: '1.0 downloaded',
      overrides: DOWNLOADED,
      rows: 2,
    },
    {
      language: 'Polish',
      locale: 'pl',
      dir: 'ltr',
      state: '1.0 downloaded',
      overrides: DOWNLOADED,
      rows: 2,
    },
  ] as const)(
    'in $language, with $state, every footer control sits inside the dialog, on $rows row(s)',
    async ({ locale, dir, overrides, rows }) => {
      await showIn(locale, dir);
      installMockBridge();
      applyV1UpgradeSnapshot(makeSnapshot(overrides));
      renderWithI18n(<V1UpgradeDialogHost />);
      act(() => {
        openV1UpgradeDialog();
      });
      const dialog = await screen.findByTestId('v1-upgrade-dialog');
      await document.fonts.ready;
      await animationsSettled(dialog);

      const dialogBox = dialog.getBoundingClientRect();
      const controls = {
        guide: within(dialog).getByTestId('v1-upgrade-migration-guide'),
        secondary: within(dialog).getByTestId('v1-upgrade-cancel'),
        primary: within(dialog).getByTestId('v1-upgrade-primary'),
      };
      const boxes = {
        guide: controls.guide.getBoundingClientRect(),
        secondary: controls.secondary.getBoundingClientRect(),
        primary: controls.primary.getBoundingClientRect(),
      };

      const outsideTheDialog = Object.entries(boxes)
        .filter(([, box]) => box.left < dialogBox.left || box.right > dialogBox.right)
        .map(([name]) => name);
      expect(outsideTheDialog).toEqual([]);

      const middle = (box: DOMRect) => box.top + box.height / 2;
      expect(Math.abs(middle(boxes.secondary) - middle(boxes.primary))).toBeLessThanOrEqual(1);
      if (rows === 1) {
        expect(Math.abs(middle(boxes.guide) - middle(boxes.primary))).toBeLessThanOrEqual(1);
      } else {
        expect(boxes.guide.bottom).toBeLessThanOrEqual(boxes.primary.top);
      }

      const footer = controls.primary.closest('[data-slot="dialog-footer"]');
      if (!(footer instanceof HTMLElement)) throw new Error('the dialog has no footer');
      const footerBox = footer.getBoundingClientRect();
      const footerStyle = getComputedStyle(footer);
      if (dir === 'rtl') {
        expect(boxes.primary.right).toBeLessThanOrEqual(boxes.secondary.left);
        expect(
          Math.abs(
            boxes.primary.left - (footerBox.left + Number.parseFloat(footerStyle.paddingLeft)),
          ),
        ).toBeLessThanOrEqual(1);
      } else {
        expect(boxes.secondary.right).toBeLessThanOrEqual(boxes.primary.left);
        expect(
          Math.abs(
            boxes.primary.right - (footerBox.right - Number.parseFloat(footerStyle.paddingRight)),
          ),
        ).toBeLessThanOrEqual(1);
      }
    },
  );

  test('in English, the guide link reads as one phrase, its words spaced by the text itself', async () => {
    installMockBridge();
    applyV1UpgradeSnapshot(makeSnapshot());
    renderWithI18n(<V1UpgradeDialogHost />);
    act(() => {
      openV1UpgradeDialog();
    });
    const dialog = await screen.findByTestId('v1-upgrade-dialog');
    await document.fonts.ready;
    await animationsSettled(dialog);
    const guide = within(dialog).getByRole('button', { name: 'What you need to know' });

    function rangeOver(text: string) {
      const walker = document.createTreeWalker(guide, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const start = node.textContent?.indexOf(text) ?? -1;
        if (start === -1) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + text.length);
        return range;
      }
      throw new Error(`the guide link has no text "${text}"`);
    }

    expect(guide.textContent).toBe('What you need to know');
    const you = rangeOver('you').getBoundingClientRect();
    const space = rangeOver('you ').getBoundingClientRect();
    const need = rangeOver('need').getBoundingClientRect();
    expect(you.width).toBeGreaterThan(0);
    expect(space.width - you.width).toBeGreaterThan(0);
    expect(Math.abs(need.left - space.right)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(need.top - you.top)).toBeLessThanOrEqual(1);
  });
});

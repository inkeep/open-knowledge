import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getControlPlane } from '@/lib/brain-capabilities';
import { captureBugReport } from '@/lib/bug-report-capture';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { HelpPopover } from './HelpPopover';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

const CLOUD_VERSION = '0.84.1-cloud.1596';

function installDesktopBridge(
  appVersion: string,
  host?: Pick<OkDesktopBridge, 'windowKind' | 'menu'>,
) {
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    appVersion,
    ...host,
    update: { checkNow: async () => {} },
    state: {
      query: async () => ({ schemaIncompatibility: null }),
    },
  };
}

async function openHelpPopover(triggerName = 'Resources'): Promise<HTMLElement> {
  renderWithI18n(
    <TooltipProvider>
      <HelpPopover />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: triggerName }));
  return screen.findByTestId('help-popover-version');
}

function popoverContent(row: HTMLElement): HTMLElement {
  const content = row.closest<HTMLElement>('[data-slot="popover-content"]');
  if (content === null) throw new Error('the version row is not inside the popover content');
  return content;
}

function clipping(element: HTMLElement, container: HTMLElement) {
  const box = element.getBoundingClientRect();
  const bounds = container.getBoundingClientRect();
  return {
    text: element.textContent,
    clippedInline: element.scrollWidth > element.clientWidth,
    outsideContainer: box.left < bounds.left || box.right > bounds.right,
  };
}

afterEach(() => {
  (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  act(() => i18n.activate(FALLBACK_LOCALE));
});

test('the Help version in a lone-file window requests About in a main window', async () => {
  const dispatch = vi.fn(async () => undefined);
  installDesktopBridge(CLOUD_VERSION, { windowKind: 'lone-file', menu: { dispatch } });
  const version = await openHelpPopover();
  await userEvent.click(version);
  expect(dispatch).toHaveBeenCalledWith({
    kind: 'command',
    command: 'open-settings',
    section: 'about',
  });
});

describe('HelpPopover Download app link', () => {
  test.each([
    ['latest', '0.84.1'],
    ['beta', '0.85.0-beta.3'],
    ['cloud', CLOUD_VERSION],
  ] as const)('the %s desktop app offers no Download app link', async (channel, appVersion) => {
    (window as unknown as { okDesktop?: unknown }).okDesktop = {
      appVersion,
      update: { checkNow: async () => {} },
      state: { query: async () => ({ channel, schemaIncompatibility: null }) },
    };
    await openHelpPopover();

    const resources = screen.getByRole('navigation', { name: 'Resources' });
    expect(within(resources).getByRole('link', { name: 'Docs' })).not.toBeNull();
    expect(within(resources).queryByRole('link', { name: 'Download app' })).toBeNull();
  });

  test('a browser on a local server offers Download app', async () => {
    await openWebHelpPopover();

    const resources = screen.getByRole('navigation', { name: 'Resources' });
    expect(within(resources).getByRole('link', { name: 'Download app' }).getAttribute('href')).toBe(
      'https://openknowledge.ai/download',
    );
  });

  test('a browser on a Cloud brain offers Download app', async () => {
    onTestFinished(enterCloudWebPage());
    expect(getControlPlane().kind).toBe('cloud');
    await openWebHelpPopover();

    const resources = screen.getByRole('navigation', { name: 'Resources' });
    expect(within(resources).getByRole('link', { name: 'Download app' }).getAttribute('href')).toBe(
      'https://openknowledge.ai/download',
    );
  });

  test('a browser on a phone does not offer Download app, since the app has no mobile version', async () => {
    const userAgent = vi
      .spyOn(navigator, 'userAgent', 'get')
      .mockReturnValue(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      );
    onTestFinished(() => userAgent.mockRestore());
    onTestFinished(enterCloudWebPage());
    await openWebHelpPopover();

    const resources = screen.getByRole('navigation', { name: 'Resources' });
    expect(within(resources).getByRole('link', { name: 'Docs' })).not.toBeNull();
    expect(within(resources).queryByRole('link', { name: 'Download app' })).toBeNull();
  });
});

describe('HelpPopover version footer layout', () => {
  test('a Cloud build version leaves the whole footer inside the popover with no horizontal scroll', async () => {
    installDesktopBridge(CLOUD_VERSION);
    const row = await openHelpPopover();
    const content = popoverContent(row);
    const [version, label] = Array.from(row.children) as HTMLElement[];

    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    expect(clipping(version, content)).toEqual({
      text: `v${CLOUD_VERSION}`,
      clippedInline: false,
      outsideContainer: false,
    });
    expect(clipping(label, content)).toEqual({
      text: 'About & updates',
      clippedInline: false,
      outsideContainer: false,
    });
  });

  test('a longer translated label stays inside the popover with a Cloud build version', async () => {
    i18n.load('es', spanishCatalog.messages as unknown as Messages);
    act(() => i18n.activate('es'));
    installDesktopBridge(CLOUD_VERSION);
    const row = await openHelpPopover('Recursos');
    const content = popoverContent(row);
    const label = row.children[1] as HTMLElement;

    expect(content.scrollWidth).toBeLessThanOrEqual(content.clientWidth);
    expect(clipping(label, content)).toEqual({
      text: 'Información y actualizaciones',
      clippedInline: false,
      outsideContainer: false,
    });
  });
});

describe('HelpPopover in a launcher-borne bug-report shot', () => {
  test('the open popover is already hidden when the bridge takes the screenshot', async () => {
    installDesktopBridge(CLOUD_VERSION);
    const content = popoverContent(await openHelpPopover());
    let visibilityAtCapture: string | null = null;
    const bridge = (window as unknown as { okDesktop: Record<string, unknown> }).okDesktop;
    bridge.bugReport = {
      captureScreenshot: async () => {
        visibilityAtCapture = getComputedStyle(content).visibility;
        return null;
      },
    };

    await captureBugReport({ launcherBorne: true });

    expect(visibilityAtCapture).toBe('hidden');
    await vi.waitFor(() => expect(getComputedStyle(content).visibility).toBe('visible'));
  });

  test('reporting from the popover never shows it again between the shot and its close', async () => {
    installDesktopBridge(CLOUD_VERSION);
    const content = popoverContent(await openHelpPopover());
    const seen: string[] = [];
    let sampling = false;
    const sample = () => {
      if (!content.isConnected) return;
      if (sampling) seen.push(getComputedStyle(content).visibility);
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const bridge = (window as unknown as { okDesktop: Record<string, unknown> }).okDesktop;
    bridge.bugReport = {
      captureScreenshot: async () => {
        sampling = true;
        return null;
      },
    };

    await userEvent.click(screen.getByRole('button', { name: 'Report a bug' }));

    await vi.waitFor(() => expect(content.isConnected).toBe(false));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((visibility) => visibility !== 'hidden')).toEqual([]);
    await vi.waitFor(() =>
      expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false),
    );
  });
});

async function openWebHelpPopover(): Promise<void> {
  renderWithI18n(
    <TooltipProvider>
      <HelpPopover />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
}

function popoverStillOpen(): boolean {
  const content = screen
    .queryByRole('navigation', { name: 'Resources' })
    ?.closest<HTMLElement>('[data-slot="popover-content"]');
  if (content === null || content === undefined) return false;
  return (
    content.dataset.state !== 'closed' ||
    content.getAnimations({ subtree: true }).some((animation) => animation.playState === 'running')
  );
}

function recordCloudReportRequests() {
  const requests: Array<{ popoverOpen: boolean }> = [];
  const record = () => {
    requests.push({
      popoverOpen: popoverStillOpen(),
    });
  };
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, record);
  return {
    requests,
    stop: () => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, record),
  };
}

describe('HelpPopover on a Cloud web page', () => {
  beforeEach(() => {
    onTestFinished(enterCloudWebPage());
  });

  afterEach(() => {
    forgetCloudReporter();
  });

  test('offers Report a bug only once the web reporter is ready', async () => {
    await openWebHelpPopover();
    const nav = screen.getByRole('navigation', { name: 'Resources' });
    expect(within(nav).queryByRole('button', { name: 'Report a bug' })).toBeNull();
    act(() => announceCloudReporter());
    expect(within(nav).getByRole('button', { name: 'Report a bug' })).not.toBeNull();
  });

  test('Report a bug closes the popover, then opens the web reporter once', async () => {
    const recorded = recordCloudReportRequests();
    try {
      announceCloudReporter();
      await openWebHelpPopover();

      const nav = screen.getByRole('navigation', { name: 'Resources' });
      await userEvent.click(within(nav).getByRole('button', { name: 'Report a bug' }));

      await waitFor(() => expect(recorded.requests).toEqual([{ popoverOpen: false }]));
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      recorded.stop();
    }
  });
});

describe('HelpPopover with only its Resources', () => {
  async function openResourcesOnly(): Promise<HTMLElement> {
    renderWithI18n(
      <TooltipProvider>
        <HelpPopover resourcesOnly />
      </TooltipProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
    return screen.findByRole('navigation', { name: 'Resources' });
  }

  test('on a Cloud page it lists the Resources rows under no heading, and nothing else', async () => {
    onTestFinished(enterCloudWebPage());
    announceCloudReporter();
    onTestFinished(forgetCloudReporter);

    const resources = await openResourcesOnly();

    expect(
      within(resources)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual(['Docs', 'Download app', 'Report a bug', 'Send feedback']);
    const content = popoverContent(resources);
    expect(within(content).queryByText('Resources')).toBeNull();
    expect(within(content).getAllByRole('navigation')).toEqual([resources]);
    expect(screen.queryByTestId('help-popover-version')).toBeNull();
  });

  test('on a Cloud page outside any brain, such as sign-in, it offers Report a bug once the reporter is ready', async () => {
    expect(getControlPlane().kind).not.toBe('cloud');
    const recorded = recordCloudReportRequests();
    onTestFinished(recorded.stop);
    onTestFinished(forgetCloudReporter);

    const resources = await openResourcesOnly();
    expect(within(resources).queryByRole('button', { name: 'Report a bug' })).toBeNull();
    act(() => announceCloudReporter());
    await userEvent.click(within(resources).getByRole('button', { name: 'Report a bug' }));

    await waitFor(() => expect(recorded.requests).toEqual([{ popoverOpen: false }]));
  });

  test('in the desktop app it offers no Download app link', async () => {
    installDesktopBridge(CLOUD_VERSION);

    const resources = await openResourcesOnly();

    expect(within(resources).getByRole('link', { name: 'Docs' })).not.toBeNull();
    expect(within(resources).queryByRole('link', { name: 'Download app' })).toBeNull();
  });
});

describe('HelpPopover third-party notices', () => {
  test('on the web, Third-party notices closes the popover and opens a dialog that credits the brain icon under CC BY 3.0 and links every notice', async () => {
    await openWebHelpPopover();

    await userEvent.click(screen.getByRole('button', { name: 'Third-party notices' }));

    const dialog = await screen.findByRole('dialog', { name: 'Third-party notices' });
    await waitFor(() => expect(popoverStillOpen()).toBe(false));
    expect(dialog.textContent).toContain(
      'The brain icon is based on “Brain” by Edy Susanto from Noun Project, licensed under CC BY 3.0.',
    );
    expect(within(dialog).getByRole('link', { name: '“Brain”' }).getAttribute('href')).toBe(
      'https://thenounproject.com/icon/brain-8234764/',
    );
    expect(within(dialog).getByRole('link', { name: 'CC BY 3.0' }).getAttribute('href')).toBe(
      'https://creativecommons.org/licenses/by/3.0/',
    );
    expect(
      within(dialog).getByRole('link', { name: 'All third-party notices' }).getAttribute('href'),
    ).toBe('https://github.com/inkeep/openknowledge/blob/main/THIRD_PARTY_NOTICES.md');
  });

  test('closing the Third-party notices dialog returns focus to the help menu button', async () => {
    await openWebHelpPopover();
    await userEvent.click(screen.getByRole('button', { name: 'Third-party notices' }));
    await screen.findByRole('dialog', { name: 'Third-party notices' });

    await userEvent.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Resources' })),
    );
  });

  test('in the desktop app the footer has no Third-party notices row', async () => {
    installDesktopBridge(CLOUD_VERSION);
    await openHelpPopover();

    expect(screen.queryByRole('button', { name: 'Third-party notices' })).toBeNull();
  });
});

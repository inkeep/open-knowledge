import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  OkMcpWiringConfirmRequest,
  OkMcpWiringResult,
  OkMcpWiringShowPayload,
} from '@/lib/desktop-bridge-types';
import { createMcpConsentStore, type McpConsentStore } from '@/lib/mcp-consent-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { BaseToaster } from './ui/base-toast';
import { TooltipProvider } from './ui/tooltip';

const LABEL = 'Add menu bar icon and start at login';

const PAYLOAD: OkMcpWiringShowPayload = {
  origin: 'first-run',
  showIconAndStartAtLoginOffered: true,
  detectedEditors: [],
  pathInstall: {
    commandName: 'openknowledge-cloud',
    shellDetected: false,
    rcFilesToTouch: [],
    alreadyInstalled: false,
  },
  globalSkills: [],
};

function install({
  offered = true,
  iconPlace = 'menu-bar',
  iconPlaceRead = async () => iconPlace,
  confirmResult = async () => ({ ok: true }),
  skipResult = async () => ({ ok: true }),
}: {
  offered?: boolean;
  iconPlace?: BackgroundHostIconPlace;
  iconPlaceRead?: () => Promise<BackgroundHostIconPlace>;
  confirmResult?: () => Promise<OkMcpWiringResult>;
  skipResult?: () => Promise<OkMcpWiringResult>;
} = {}) {
  const calls: string[] = [];
  const confirmRequests: OkMcpWiringConfirmRequest[] = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform: 'darwin',
      config: { mcpLauncher: 'cloud' },
      cloud: {
        backgroundHost: { iconPlace: iconPlaceRead },
      },
      mcpWiring: {
        confirm: (request: OkMcpWiringConfirmRequest) => {
          calls.push('confirm');
          confirmRequests.push(request);
          return confirmResult();
        },
        onShow: (listener: (payload: OkMcpWiringShowPayload) => void) => {
          listener({ ...PAYLOAD, showIconAndStartAtLoginOffered: offered });
          return () => {};
        },
        signalReady: () => {},
        skip: () => {
          calls.push('skip');
          return skipResult();
        },
      },
    },
  });
  const store = createMcpConsentStore();
  store.install({ bridge: window.okDesktop });
  return { calls, confirmRequests, store };
}

function renderBody(store: McpConsentStore, payload?: OkMcpWiringShowPayload) {
  renderWithI18n(
    <TooltipProvider>
      <McpConsentDialogBody store={store} payload={payload} />
    </TooltipProvider>,
  );
}

afterEach(() => {
  toast.clearAll();
  cleanup();
  delete window.okDesktop;
});

test.each([
  [
    'menu-bar',
    'Add menu bar icon and start at login',
    'Keeps folders syncing after you close the app, and starts OpenKnowledge in the menu bar when you log in.',
  ],
  [
    'tray',
    'Add system tray icon and start at login',
    'Keeps folders syncing after you close the app, and starts OpenKnowledge in the system tray when you log in.',
  ],
  [
    'none',
    'Keep running in the background and start at login',
    'Keeps folders syncing after you close the app, and opens OpenKnowledge when you log in.',
  ],
] as const)(
  'where the icon lives in the %s place, the ticked checkbox reads "%s" and its Learn more says what it does',
  async (iconPlace, label, summary) => {
    const { store } = install({ iconPlace });
    renderBody(store);
    const checkbox = await screen.findByRole('checkbox', { name: label });
    expect(checkbox).toBeChecked();

    const learnMore = page.getByRole('button', {
      name: 'Learn more about the background process',
      exact: true,
    });
    await expect.element(learnMore).toHaveTextContent('Learn more');
    await learnMore.click();
    const popover = page.getByRole('dialog', {
      name: 'Learn more about the background process',
      exact: true,
    });
    await expect.element(popover).toBeVisible();
    await expect.element(popover).toMatchTextContent(summary);
    expect(checkbox).toBeChecked();
  },
);

test.each(['Skip for now', 'Escape'] as const)(
  '%s ends first-launch setup without turning anything on',
  async (action) => {
    const { calls, store } = install();
    renderBody(store);
    const setup = await screen.findByRole('alertdialog');
    expect(await within(setup).findByRole('checkbox', { name: LABEL })).toBeChecked();
    if (action === 'Escape') await userEvent.keyboard('{Escape}');
    else await userEvent.click(within(setup).getByRole('button', { name: action }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(calls).toEqual(['skip']);
  },
);

test.each([true, false])(
  'Finish with the box ticked=%s asks to turn on the icon and Start at login only when ticked',
  async (ticked) => {
    const { calls, confirmRequests, store } = install();
    renderBody(store);
    const checkbox = await screen.findByRole('checkbox', { name: LABEL });
    if (!ticked) await userEvent.click(checkbox);
    await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(confirmRequests).toHaveLength(1);
    expect(confirmRequests[0]?.showIconAndStartAtLogin).toBe(ticked ? true : undefined);
    expect(calls).toEqual(['confirm']);
  },
);

test('Finish pressed while the icon place is still being read waits and then asks for the ticked box', async () => {
  const iconPlaceAnswer = Promise.withResolvers<BackgroundHostIconPlace>();
  const { confirmRequests, store } = install({ iconPlaceRead: () => iconPlaceAnswer.promise });
  renderBody(store);
  const finish = await screen.findByRole('button', { name: 'Finish setup' });
  finish.focus();
  await userEvent.keyboard('{Enter}');
  await act(async () => iconPlaceAnswer.resolve('menu-bar'));
  expect(await screen.findByRole('checkbox', { name: LABEL })).toBeChecked();
  await userEvent.click(screen.getByRole('button', { name: 'Finish setup' }));
  await waitFor(() => expect(store.getSnapshot()).toBeNull());
  expect(confirmRequests).toEqual([expect.objectContaining({ showIconAndStartAtLogin: true })]);
});

test.each([
  [
    'menu-bar',
    'icon',
    LABEL,
    "Couldn't turn on the icon or Start at login. Turn them on in Settings > Startup and background.",
  ],
  [
    'menu-bar',
    'start-at-login',
    LABEL,
    "Couldn't turn on Start at login. Turn it on in Settings > Startup and background.",
  ],
  [
    'none',
    'icon',
    'Keep running in the background and start at login',
    "Couldn't keep running in the background or turn on Start at login. Turn them on in Settings > Startup and background.",
  ],
  [
    'menu-bar',
    'start-at-login-held',
    LABEL,
    'Start at login needs approval. Allow it in Settings > Startup and background.',
  ],
] as const)(
  'where the icon lives in the %s place, Finish closes setup and reports the %s outcome once',
  async (iconPlace, part, label, message) => {
    const confirmResult = { ok: true, showIconAndStartAtLoginNotApplied: part } as const;
    const { store } = install({ iconPlace, confirmResult: async () => confirmResult });
    const noticesPublished = vi.spyOn(toast, 'show');
    onTestFinished(() => noticesPublished.mockRestore());
    renderWithI18n(
      <TooltipProvider>
        <McpConsentDialogBody store={store} />
        <BaseToaster />
      </TooltipProvider>,
    );
    expect(await screen.findByRole('checkbox', { name: label })).toBeChecked();
    const finish = screen.getByRole('button', { name: 'Finish setup' });
    finish.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
    expect(await notices.findByText(message)).toBeVisible();
    expect(notices.getAllByText(message)).toHaveLength(1);
    expect(
      noticesPublished.mock.calls
        .map(([notice]) => notice)
        .filter(({ tone }) => tone === 'error' || tone === 'warning'),
    ).toEqual([
      {
        title: message,
        tone: part === 'start-at-login-held' ? 'warning' : 'error',
        lifetime: { kind: 'until-closed' },
      },
    ]);
  },
);

test.each(['Finish setup', 'Skip for now'])(
  'where setup does not offer it, there is no checkbox and %s asks for nothing',
  async (action) => {
    const { store, calls, confirmRequests } = install({ offered: false });
    renderBody(store);
    await userEvent.click(await screen.findByRole('button', { name: action }));
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(screen.queryByRole('checkbox', { name: LABEL })).toBeNull();
    expect(confirmRequests.every((request) => request.showIconAndStartAtLogin === undefined)).toBe(
      true,
    );
    expect(calls).toEqual([action === 'Finish setup' ? 'confirm' : 'skip']);
  },
);

test('a pending Skip shows Working on Skip and leaves the Finish label intact', async () => {
  const pending = Promise.withResolvers<OkMcpWiringResult>();
  const refusal = { ok: false, error: 'Could not save the setup choice' } as const;
  onTestFinished(() => pending.resolve(refusal));
  const { store } = install({ skipResult: () => pending.promise });
  renderBody(store);
  await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
  expect(screen.getByRole('button', { name: 'Finish setup' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  expect(screen.getByRole('button', { name: 'Working' })).toHaveAttribute('aria-disabled', 'true');
  await act(async () => pending.resolve(refusal));
  expect(screen.getByRole('button', { name: 'Skip for now' })).toBeEnabled();
});

test.each(['Finish setup', 'Skip for now'])(
  'a held %s keeps keyboard focus and Enter retries without another request while busy',
  async (action) => {
    const pending = Promise.withResolvers<OkMcpWiringResult>();
    const refusal = { ok: false, error: 'Could not save the setup choice' } as const;
    onTestFinished(() => pending.resolve(refusal));
    let firstRequest = true;
    const result = async (): Promise<OkMcpWiringResult> => {
      if (!firstRequest) return { ok: true };
      firstRequest = false;
      return pending.promise;
    };
    const finishing = action === 'Finish setup';
    const { store, calls } = install(
      finishing ? { confirmResult: result } : { skipResult: result },
    );
    renderBody(store);
    const button = await screen.findByRole('button', { name: action });
    button.focus();
    const request = finishing ? 'confirm' : 'skip';
    await userEvent.keyboard('{Enter}');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    expect(calls).toEqual([request]);
    expect(store.getSnapshot()).not.toBeNull();
    await act(async () => pending.resolve(refusal));
    expect(button).toHaveAttribute('aria-disabled', 'false');
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(store.getSnapshot()).toBeNull());
    expect(calls).toEqual([request, request]);
  },
);

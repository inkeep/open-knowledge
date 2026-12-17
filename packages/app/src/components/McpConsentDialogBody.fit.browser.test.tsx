import { DESKTOP_WINDOW_DEFAULT_SIZE } from '@inkeep/openknowledge-core/constants/chrome';
import { ALL_EDITOR_IDS, EDITOR_LABELS } from '@inkeep/openknowledge-core/constants/editors';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkMcpWiringShowPayload, OkOnboardingToastPayload } from '@/lib/desktop-bridge-types';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { createMcpConsentStore } from '@/lib/mcp-consent-store';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { BaseToaster } from './ui/base-toast';
import { TooltipProvider } from './ui/tooltip';

function firstRun(tools: number, holdingEntry: number): OkMcpWiringShowPayload {
  return {
    origin: 'first-run',
    showIconAndStartAtLoginOffered: true,
    detectedEditors: ALL_EDITOR_IDS.slice(0, tools).map((id, index) => ({
      id,
      label: EDITOR_LABELS[id],
      detected: true,
      willReplace: index < holdingEntry,
      configPath: `~/.config/${id}/mcp.json`,
      entryLocator: 'mcpServers.openknowledge-cloud',
    })),
    pathInstall: {
      commandName: 'openknowledge-cloud',
      shellDetected: true,
      rcFilesToTouch: ['~/.zshrc'],
      alreadyInstalled: false,
    },
    globalSkills: [
      {
        id: 'discovery',
        installed: false,
        skipped: [],
        name: 'open-knowledge-discovery',
        paths: ['~/.claude/skills/open-knowledge-discovery'],
      },
    ],
  };
}

function installDesktop(payload: OkMcpWiringShowPayload) {
  vi.stubGlobal('okDesktop', {
    platform: 'darwin',
    config: { mcpLauncher: 'cloud' },
    cloud: {
      backgroundHost: { iconPlace: async () => 'menu-bar' },
    },
    onboarding: {
      onToast(listener: (warning: OkOnboardingToastPayload) => void) {
        listener(startupWarning);
        return () => {};
      },
    },
    mcpWiring: {
      confirm: async () => ({ ok: true }),
      onShow(listener: (request: OkMcpWiringShowPayload) => void) {
        listener(payload);
        return () => {};
      },
      signalReady: () => {},
      skip: async () => ({ ok: true }),
    },
  });
  const store = createMcpConsentStore();
  store.install({ bridge: window.okDesktop });
  return store;
}

async function expectNothingToScroll() {
  const body = document.querySelector<HTMLElement>('[data-slot="alert-dialog-body"]');
  expect(body).not.toBeNull();
  if (body === null) return;
  expect(getComputedStyle(body).overflowY).toBe('auto');
  expect(body).toContainElement(screen.getByTestId('mcp-consent-path-checkbox'));
  expect(body).toContainElement(
    await screen.findByRole('checkbox', { name: 'Add menu bar icon and start at login' }),
  );
  expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight);
  const popupElement = screen.getByRole('alertdialog');
  await Promise.allSettled(popupElement.getAnimations().map((animation) => animation.finished));
  expect(popupElement.getAnimations()).toEqual([]);
  expect(popupElement.scrollHeight).toBeLessThanOrEqual(popupElement.clientHeight);
  const popup = popupElement.getBoundingClientRect();
  expect(popup.top).toBeGreaterThanOrEqual(0);
  expect(popup.bottom).toBeLessThanOrEqual(window.innerHeight);
  for (const button of [
    screen.getByTestId('mcp-consent-skip'),
    screen.getByTestId('mcp-consent-add'),
  ]) {
    const shown = button.getBoundingClientRect();
    expect(shown.top).toBeGreaterThanOrEqual(popup.top);
    expect(shown.bottom).toBeLessThanOrEqual(popup.bottom);
  }
}

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.unstubAllGlobals();
});

const EVERY_TOOL = ALL_EDITOR_IDS.length;

test.each([
  {
    case: 'every AI tool, all but one already connected',
    tools: EVERY_TOOL,
    holdingEntry: EVERY_TOOL - 1,
  },
  { case: 'every AI tool, all already connected', tools: EVERY_TOOL, holdingEntry: EVERY_TOOL },
  { case: 'a few AI tools, none connected yet', tools: 4, holdingEntry: 0 },
])(
  'first run with $case shows every row and both buttons in a desktop window at its default size, before and after the boxes are ticked',
  async ({ tools, holdingEntry }) => {
    const { innerWidth: width, innerHeight: height } = window;
    onTestFinished(() => page.viewport(width, height));
    await page.viewport(DESKTOP_WINDOW_DEFAULT_SIZE.width, DESKTOP_WINDOW_DEFAULT_SIZE.height);
    const store = installDesktop(firstRun(tools, holdingEntry));
    renderWithI18n(
      <TooltipProvider>
        <McpConsentDialogBody store={store} />
      </TooltipProvider>,
    );

    await expect.element(page.getByRole('alertdialog', { name: /Let's get set up/ })).toBeVisible();
    expect(screen.getByTestId('alert-dialog-drag-strip')).toBeInTheDocument();
    await document.fonts.ready;
    expect(window.innerHeight).toBe(DESKTOP_WINDOW_DEFAULT_SIZE.height);
    await expectNothingToScroll();

    await userEvent.click(screen.getByTestId('mcp-consent-connect-checkbox'));
    await expect.element(page.getByTestId('mcp-consent-connect-checkbox')).toBeChecked();
    await expect.element(page.getByTestId('mcp-consent-skill-checkbox')).toBeChecked();
    await expect.element(page.getByTestId('mcp-consent-path-checkbox')).toBeChecked();
    await expectNothingToScroll();
  },
);

test.each([
  { width: 720, height: 480, name: 'the minimum window size', scrollDialog: false },
  { width: 480, height: 320, name: '150% zoom in the minimum window', scrollDialog: true },
  { width: 741, height: 289, name: 'high zoom with a horizontal footer', scrollDialog: true },
])('a startup warning leaves setup usable at $name', async ({ width, height, scrollDialog }) => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, height);
  const store = installDesktop(firstRun(4, 0));
  const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
  if (unsubscribe) onTestFinished(unsubscribe);
  renderWithI18n(
    <TooltipProvider>
      <BaseToaster />
      <McpConsentDialogBody store={store} />
    </TooltipProvider>,
  );

  const warning = await screen.findByText(/OpenKnowledge no longer reads/);
  await screen.findByRole('checkbox', { name: 'Add menu bar icon and start at login' });
  await document.fonts.ready;
  const popup = screen.getByRole('alertdialog');
  const finish = screen.getByTestId('mcp-consent-add');
  const choice = screen.getByTestId('mcp-consent-path-checkbox');
  const tray = warning.closest('[data-slot="toast-viewport"]');
  if (!tray) throw new Error('Missing notification tray');
  await expect.poll(() => tray.clientHeight).toBeGreaterThan(0);
  await expect
    .poll(() => popup.getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(tray.getBoundingClientRect().top);
  await Promise.allSettled(popup.getAnimations().map((animation) => animation.finished));
  if (!scrollDialog) {
    const dialog = popup.getBoundingClientRect();
    expect(finish.getBoundingClientRect().bottom).toBeLessThanOrEqual(dialog.bottom);
    const box = choice.getBoundingClientRect();
    expect(
      choice.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
    ).toBe(true);
  }
  await userEvent.click(choice);
  expect(choice).not.toBeChecked();
  await userEvent.click(finish);
  await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
});

import { DESKTOP_WINDOW_DEFAULT_SIZE } from '@inkeep/openknowledge-core/constants/chrome';
import { ALL_EDITOR_IDS, EDITOR_LABELS } from '@inkeep/openknowledge-core/constants/editors';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkDesktopBridge, OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import { createMcpConsentStore } from '@/lib/mcp-consent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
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
        name: 'open-knowledge-discovery',
        paths: ['~/.claude/skills/open-knowledge-discovery'],
      },
    ],
  };
}

function installDesktop() {
  const bridge = {
    platform: 'darwin',
    config: { mcpLauncher: 'cloud' },
    cloud: {
      backgroundHost: { iconPlace: async () => 'menu-bar' },
    },
    mcpWiring: {
      confirm: async () => ({ ok: true }),
      onShow: () => () => {},
      signalReady: () => {},
      skip: async () => ({ ok: true }),
    },
  };
  (window as unknown as { okDesktop: unknown }).okDesktop = bridge;
  const store = createMcpConsentStore();
  store.install({ bridge: bridge as unknown as OkDesktopBridge });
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
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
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
    const store = installDesktop();
    renderWithI18n(
      <TooltipProvider>
        <McpConsentDialogBody store={store} payload={firstRun(tools, holdingEntry)} />
      </TooltipProvider>,
    );

    await expect.element(page.getByRole('alertdialog', { name: /Let's get set up/ })).toBeVisible();
    expect(screen.getByTestId('alert-dialog-drag-strip')).toBeInTheDocument();
    await document.fonts.ready;
    expect(window.innerHeight).toBe(DESKTOP_WINDOW_DEFAULT_SIZE.height);
    await expectNothingToScroll();

    await userEvent.click(screen.getByTestId('mcp-consent-connect-checkbox'));
    await userEvent.click(screen.getByTestId('mcp-consent-skill-checkbox'));
    await expect.element(page.getByTestId('mcp-consent-restart-hint')).toBeVisible();
    await expectNothingToScroll();
  },
);

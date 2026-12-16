import { CLOUD_APP_DOWNLOAD_URL } from '@inkeep/openknowledge-core/cloud-constants';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { requestArrivalFocus } from './brain-switch';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const HANDBOOK = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'editor',
} as const;

withAppStylesheet();

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  await page.viewport(1280, 800);
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanupCloudWeb();
});

async function openHome(brains: readonly (typeof HANDBOOK)[]) {
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [...brains] });
  await shownAt('/acme');
  return waitFor(() =>
    within(screen.getByRole('main')).getByRole('button', { name: /^Use with agents/ }),
  );
}

function agentsToggle() {
  return within(screen.getByRole('banner', { name: 'Application' })).getByRole('button', {
    name: 'Agents',
  });
}

function edges(element: Element) {
  const { top, right, bottom, left } = element.getBoundingClientRect();
  return { top, right, bottom, left };
}

const setupHeading = () =>
  screen.getByRole('heading', { level: 2, name: 'Use agents with OpenKnowledge' });

const agentsPanel = () => screen.queryByRole('region', { name: 'Agent panel' });

const PRESS_SHIFT_MOD_L = '{Control>}{Shift>}[KeyL]{/Shift}{/Control}';

test('Use with agents on Home opens the pane the top bar toggles, with the two ways in and no chat', async () => {
  const action = await openHome([HANDBOOK]);
  expect(agentsPanel()).toBeNull();
  expect(agentsToggle().getAttribute('aria-pressed')).toBe('false');

  await userEvent.click(action);
  const panel = await screen.findByRole('region', { name: 'Agent panel' });
  const card = within(panel);
  expect(document.activeElement).toBe(
    card.getByRole('heading', { level: 2, name: 'Use agents with OpenKnowledge' }),
  );
  expect(agentsToggle().getAttribute('aria-pressed')).toBe('true');
  expect(card.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
    'Connect your AI tool',
    'Get the desktop app',
  ]);
  expect(card.getByRole('link', { name: 'Setup steps' }).getAttribute('href')).toBe(
    'https://openknowledge.com/docs/ai-tools/connect-mcp',
  );
  expect(card.getByRole('link', { name: 'Download the app' }).getAttribute('href')).toBe(
    CLOUD_APP_DOWNLOAD_URL,
  );
  expect(card.queryByRole('textbox')).toBeNull();
  expect(card.queryByRole('tab')).toBeNull();

  await userEvent.click(agentsToggle());
  expect(agentsPanel()).toBeNull();
  expect(document.activeElement).toBe(agentsToggle());
});

test('on a phone the pane offers the MCP address and Add to Claude, prefilled with this server, and no desktop download', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36',
  );
  await page.viewport(390, 800);
  const card = await openHome([]);
  expect(card.textContent).toBe('Use with agentsConnect your AI tool.');

  await userEvent.click(card);
  const panel = within(await screen.findByRole('region', { name: 'Agent panel' }));
  expect(panel.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(
    ['Connect your AI tool', 'Add to Claude'],
  );
  expect(panel.getByRole('button', { name: 'Copy MCP address' })).toBeTruthy();
  const install = new URL(
    panel.getByRole('link', { name: 'Add to Claude' }).getAttribute('href') ?? '',
  );
  expect(`${install.origin}${install.pathname}`).toBe('https://claude.ai/customize/connectors');
  expect(Object.fromEntries(install.searchParams)).toEqual({
    modal: 'add-custom-connector',
    connectorName: 'OpenKnowledge',
    connectorUrl: `${location.origin}/mcp`,
  });
  expect(panel.queryByRole('link', { name: 'Download the app' })).toBeNull();
});

test('the pane copies the MCP address of the server the page is on', async () => {
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  await userEvent.click(await openHome([HANDBOOK]));

  await userEvent.click(screen.getByRole('button', { name: 'Copy MCP address' }));
  expect(writeText).toHaveBeenCalledExactlyOnceWith(`${location.origin}/mcp`);
});

test.each([
  { window: 'wide', width: 1280 },
  { window: 'narrow', width: 390 },
])(
  'in a $window window Shift+Mod+L on Home toggles the pane, and closing it from inside returns focus to the page',
  async ({ width }) => {
    await page.viewport(width, 800);
    await openHome([HANDBOOK]);

    await userEvent.keyboard(PRESS_SHIFT_MOD_L);
    const copy = await screen.findByRole('button', { name: 'Copy MCP address' });
    copy.focus();
    await userEvent.keyboard(PRESS_SHIFT_MOD_L);

    expect(agentsPanel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  },
);

test('AltGr+Shift+L, which types Ł on a Polish Windows keyboard, does not open the pane on Home', async () => {
  await openHome([HANDBOOK]);
  const pressed: boolean[] = [];
  function record(event: KeyboardEvent) {
    if (event.code === 'KeyL') pressed.push(event.defaultPrevented);
  }
  window.addEventListener('keydown', record, { capture: true });
  onTestFinished(() => window.removeEventListener('keydown', record, { capture: true }));

  await userEvent.keyboard('{Control>}{Alt>}{Shift>}[KeyL]{/Shift}{/Alt}{/Control}');
  expect(pressed).toEqual([false]);
  expect(agentsPanel()).toBeNull();
});

test('opening the pane from the top bar or the keyboard moves focus into it', async () => {
  await openHome([HANDBOOK]);

  await userEvent.click(agentsToggle());
  expect(document.activeElement).toBe(setupHeading());
  await userEvent.click(agentsToggle());
  expect(agentsPanel()).toBeNull();

  await userEvent.keyboard(PRESS_SHIFT_MOD_L);
  expect(document.activeElement).toBe(setupHeading());
});

test('the pane keeps focus opened by the keyboard before Home loads, over the greeting the shell asked to focus', async () => {
  let lists!: ReturnType<SettingsApiFake['hold']>;
  requestArrivalFocus('/acme');
  const { shownAt } = renderCloudWebAt(
    '/acme',
    { workspaces: [ACME], brains: [HANDBOOK] },
    undefined,
    (fake) => {
      lists = fake.hold('brains.list');
      onTestFinished(lists.release);
    },
  );
  await lists.reached;
  await shownAt('/acme');
  expect(document.activeElement).toBe(document.body);

  await userEvent.keyboard(PRESS_SHIFT_MOD_L);
  expect(document.activeElement).toBe(setupHeading());

  lists.release();
  await within(screen.getByRole('main')).findByRole('button', { name: /^Use with agents/ });
  expect(screen.getByRole('heading', { level: 1 })).toHaveAttribute('data-slot', 'arrival-heading');
  expect(document.activeElement).toBe(setupHeading());
});

test('narrowing the window under an open pane moves focus off the Home it covers', async () => {
  const action = await openHome([HANDBOOK]);
  await userEvent.click(agentsToggle());
  action.focus();
  expect(document.activeElement).toBe(action);

  await page.viewport(390, 800);
  await waitFor(() => expect(document.activeElement).toBe(setupHeading()));
});

test('in a narrow window the pane covers Home until the toggle closes it', async () => {
  await page.viewport(390, 800);
  await userEvent.click(await openHome([HANDBOOK]));

  const panel = await screen.findByRole('region', { name: 'Agent panel' });
  const main = screen.getByRole('main', { hidden: true });
  expect(main.closest('[inert]')).not.toBeNull();
  expect(edges(panel)).toEqual(edges(main));

  await userEvent.click(agentsToggle());
  expect(agentsPanel()).toBeNull();
  expect(main.closest('[inert]')).toBeNull();
});

test('an empty workspace Home offers Use with agents as a card beside New brain and Invite people', async () => {
  const card = await openHome([]);
  const names = [...(card.parentElement?.children ?? [])].map((button) => button.textContent);
  expect(names).toHaveLength(3);
  expect(names[0]).toMatch(/^New brain/);
  expect(names[1]).toMatch(/^Invite people/);
  expect(names[2]).toBe('Use with agentsConnect your AI tool or get the desktop app.');

  await userEvent.click(card);
  expect(
    await screen.findByRole('heading', { level: 2, name: 'Use agents with OpenKnowledge' }),
  ).toBeTruthy();
});

import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { ShellSearchPalette } from '@/cloud-web/ShellSearchPalette';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { themeColorTransitionsActive } from '@/lib/theme-color-transitions';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await commands.parkPointerOutsideViewport();
});

async function enableTouch() {
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  expect(matchMedia('(pointer: coarse) and (hover: none)').matches).toBe(true);
}

async function darkHeader() {
  document.documentElement.classList.add('dark');
  onTestFinished(() => document.documentElement.classList.remove('dark'));
  await expect.poll(() => themeColorTransitionsActive()).toBe(false);
  const { getByText } = renderWithI18n(
    <div data-app-header="">
      <Button variant="ghost" data-state="open">
        Open menu
      </Button>
      <Button variant="ghost" aria-expanded="true">
        Expanded menu
      </Button>
      <Button variant="ghost">Plain button</Button>
      <span className="bg-primary/10">Pressed tint</span>
    </div>,
  );
  const tint = getComputedStyle(getByText('Pressed tint')).backgroundColor;
  const openMenu = getByText('Open menu');
  const expandedMenu = getByText('Expanded menu');
  const fill = getComputedStyle(expandedMenu).backgroundColor;
  expect(fill).not.toBe('rgba(0, 0, 0, 0)');
  expect(getComputedStyle(openMenu).backgroundColor).toBe(fill);
  expect(tint).not.toBe(fill);
  return { tint, fill, plainButton: getByText('Plain button') };
}

test('a tap leaves the dark phone Agents button with its pressed tint even while hover sticks', async () => {
  await enableTouch();
  await openPaneWindow();
  await page.viewport(390, 844);
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(agents).toHaveTextContent('');
  const { tint, fill } = await darkHeader();
  await tapElementCenter(agents.element());
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  expect(agents.element().matches(':hover')).toBe(true);
  await expect.poll(() => getComputedStyle(agents.element()).backgroundColor).toBe(tint);
  expect(getComputedStyle(agents.element()).backgroundColor).not.toBe(fill);
});

test('a tap leaves an unpressed dark header button without the hover fill while hover sticks', async () => {
  await enableTouch();
  const { fill, plainButton } = await darkHeader();
  await tapElementCenter(plainButton);
  expect(plainButton.matches(':hover')).toBe(true);
  await settleAnimations();
  expect(getComputedStyle(plainButton).backgroundColor).not.toBe(fill);
});

test('brain and Home search show the label and adapt the shortcut to touch alone', async () => {
  await enableTouch();
  await openPaneWindow({ viewport: { width: 820, height: 1180 } });
  const brain = page.getByRole('banner').getByRole('button', { name: /^Search / });
  const home = renderWithI18n(<ShellSearchPalette />);
  const shell = page
    .elementLocator(home.container)
    .getByRole('button', { name: 'Search', exact: true });
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(matchMedia('(any-pointer: fine)').matches).toBe(false);
  for (const search of [brain, shell]) {
    await expect.element(search).toBeVisible();
    expect(search.element().innerText).toMatch(/^Search/);
    expect(search.element().getAttribute('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+K$/);
    const keycap = search.getByText(/^(Ctrl|⌘) K$/);
    expect(keycap.query()?.checkVisibility() ?? false).toBe(false);
  }
});

test('keyboard focus on the phone search icon shows its shortcut in the tooltip', async () => {
  await enableTouch();
  await page.viewport(390, 844);
  renderWithI18n(
    <TooltipProvider>
      <a href="#before">Before</a>
      <ShellSearchPalette />
    </TooltipProvider>,
  );
  const search = page.getByRole('button', { name: 'Search', exact: true });
  await expect.element(search).toHaveTextContent('');
  expect(search.element().getAttribute('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+K$/);
  page.getByRole('link', { name: 'Before' }).element().focus();
  await userEvent.tab();
  await expect.element(search).toHaveFocus();
  const tooltip = page.getByRole('tooltip', { name: /^Search/ });
  await expect.element(tooltip.getByText(/^(Ctrl|⌘) K$/)).toBeVisible();
});

test('focus stays on Agents as the phone rotates to the wide layout and back', async () => {
  await enableTouch();
  await openPaneWindow();
  await openPaneDocument();
  await page.viewport(390, 844);
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveTextContent('');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('editor')).toBeVisible();
  agents.element().focus();
  await expect.element(agents).toHaveFocus();

  await page.viewport(900, 844);
  await expect.element(agents).toHaveTextContent('Agents');
  expect(agents.element()).toHaveFocus();
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  expect(agents.element()).toHaveFocus();
});

test('opening Agents by keyboard after rotating back to the page moves focus inside the pane', async () => {
  await enableTouch();
  await LazySessionsHost.preload();
  await openPaneWindow();
  await openPaneDocument();
  const agents = paneButton('Agents');
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  await expect.element(paneUnit('editor')).toBeVisible();
  await page.viewport(900, 844);
  await expect.element(agents).toHaveTextContent('Agents');
  await page.viewport(390, 844);
  await expect.element(agents).toHaveTextContent('');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  agents.element().focus();
  await expect.element(agents).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('region', { name: 'Agent panel' })).toBeVisible();
  await expect.poll(() => paneUnit('agents').contains(document.activeElement)).toBe(true);
});

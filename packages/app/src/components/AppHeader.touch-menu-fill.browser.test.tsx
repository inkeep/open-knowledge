import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { themeColorTransitionsActive } from '@/lib/theme-color-transitions';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { rgba, settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { openPaneWindow, paneButton } from './pane-window.test-helper';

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
  return { openMenu, expandedMenu };
}

test('open and expanded dark header menus keep the mouse hover fill on touch', async () => {
  expect(matchMedia('(pointer: fine) and (hover: hover)').matches).toBe(true);
  await openPaneWindow();
  const { openMenu, expandedMenu } = await darkHeader();
  const agents = paneButton('Agents');
  onTestFinished(() => commands.parkPointerOutsideViewport());
  await agents.hover();
  await settleAnimations();
  expect(agents.element().matches(':hover')).toBe(true);
  const hoverFill = getComputedStyle(agents.element()).backgroundColor;
  expect(rgba(hoverFill)[3]).toBeGreaterThan(0);
  expect(getComputedStyle(openMenu).backgroundColor).toBe(hoverFill);
  expect(getComputedStyle(expandedMenu).backgroundColor).toBe(hoverFill);

  await enableTouch();
  await settleAnimations();
  expect.soft(getComputedStyle(openMenu).backgroundColor).toBe(hoverFill);
  expect.soft(getComputedStyle(expandedMenu).backgroundColor).toBe(hoverFill);
});

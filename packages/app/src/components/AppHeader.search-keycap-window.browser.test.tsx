import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { ShellSearchPalette } from '@/cloud-web/ShellSearchPalette';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await commands.parkPointerOutsideViewport();
});

test.each([
  { input: 'a fine pointer with a stubbed coarse primary matchMedia response', coarse: true },
  { input: 'a fine primary pointer', coarse: false },
])('brain and Home search show the label and adapt the shortcut to $input', async ({ coarse }) => {
  if (coarse) {
    const native = window.matchMedia.bind(window);
    const media = vi
      .spyOn(window, 'matchMedia')
      .mockImplementation((query) => native(query === '(pointer: coarse)' ? 'all' : query));
    onTestFinished(() => media.mockRestore());
  }
  await openPaneWindow({ viewport: { width: 820, height: 1180 } });
  const brain = page.getByRole('banner').getByRole('button', { name: /^Search / });
  const home = renderWithI18n(<ShellSearchPalette />);
  const shell = page
    .elementLocator(home.container)
    .getByRole('button', { name: 'Search', exact: true });
  expect(matchMedia('(pointer: coarse)').matches).toBe(coarse);
  expect(matchMedia('(any-pointer: fine)').matches).toBe(true);
  for (const search of [brain, shell]) {
    await expect.element(search).toBeVisible();
    expect(search.element().innerText).toMatch(/^Search/);
    expect(search.element().getAttribute('aria-keyshortcuts')).toMatch(/^(Control|Meta)\+K$/);
    await expect.element(search.getByText(/^(Ctrl|⌘) K$/)).toBeVisible();
  }
});

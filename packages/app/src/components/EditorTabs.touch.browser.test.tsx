import { expect, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';
import { openSpec, specTab } from './editor-tab-folder-hints.test-helper';

function touchPoint(element: Element) {
  const box = element.getBoundingClientRect();
  let x = box.left + box.width / 2;
  let y = box.top + box.height / 2;
  for (let frame = window; frame.frameElement instanceof HTMLElement; frame = frame.parent) {
    const host = frame.frameElement;
    const frameBox = host.getBoundingClientRect();
    const scale = frameBox.width / host.offsetWidth;
    x = frameBox.left + (host.clientLeft + x) * scale;
    y = frameBox.top + (host.clientTop + y) * scale;
  }
  return { x, y };
}

test('a stationary touch on a tab reveals its folder above the existing path actions', async ({
  onTestFinished,
}) => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['start.md', 'east/shared/SPEC.md', 'east/index.md'],
  });
  await openSpec('east');

  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await page.viewport(820, 1180);
  const tab = specTab('east');
  await expect.element(tab).toBeVisible();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [touchPoint(tab.element())],
  });
  const menu = page.getByRole('menu');
  try {
    await vi.advanceTimersByTimeAsync(500);
    await expect.element(menu).toBeVisible();
    await vi.advanceTimersByTimeAsync(500);
  } finally {
    await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  vi.useRealTimers();
  expect(menu.query()).toHaveAttribute('data-open');

  const copyPath = menu.getByRole('menuitem', { name: 'Copy path', exact: true });
  await expect.element(copyPath).toBeVisible();
  const folder = menu.getByText('east/shared', { exact: true });
  expect(folder.query()).toBeVisible();
  const close = menu.getByRole('menuitem', { name: 'Close', exact: true });
  expect(folder.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    close.element().getBoundingClientRect().top,
  );

  await copyPath.click();
  await expect
    .element(page.getByRole('menuitem', { name: 'Full path', exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole('menuitem', { name: 'Relative path', exact: true }))
    .toBeVisible();
});

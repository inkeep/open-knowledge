import { expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { desktopWindowRouter } from '@/cloud-web/desktop-window/window-router';
import { openHeaderWindow } from './app-header-window.test-helper';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

function leftOf(element: Element): number {
  return element.getBoundingClientRect().left;
}

test('in a desktop window the top bar ends with Move to cloud, Resources, the divider, then Terminal and Agents, and Tab follows that order', async () => {
  await openHeaderWindow({
    platform: 'darwin',
    locale: 'en',
    viewport: { width: 1280, height: 800 },
  });
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  const button = (name: string) => banner.getByRole('button', { name, exact: true });
  const names = ['Move to cloud', 'Resources', 'Terminal', 'Agents'];
  for (const name of names) await expect.element(button(name)).toBeVisible();
  expect(button('Resources').elements()).toHaveLength(1);
  const divider = banner.getByTestId('header-pane-divider');
  await expect.element(divider).toBeVisible();

  const placed = [
    ...names.map((name) => ({ name, left: leftOf(button(name).element()) })),
    { name: 'divider', left: leftOf(divider.element()) },
  ];
  expect(placed.toSorted((a, b) => a.left - b.left).map(({ name }) => name)).toEqual([
    'Move to cloud',
    'Resources',
    'divider',
    'Terminal',
    'Agents',
  ]);

  const controls = names.map((name) => ({ name, element: button(name).element() }));
  button('Search brain').element().focus();
  const reached: string[] = [];
  for (const _ of names) {
    await userEvent.tab();
    reached.push(
      controls.find(({ element }) => element === document.activeElement)?.name ??
        String(document.activeElement?.outerHTML),
    );
  }
  expect(reached).toEqual(names);
});

test('in the Beta app on Windows in French at the minimum window size, Resources moves into More actions, opens from there, and no control reaches under the window buttons', async () => {
  await openHeaderWindow({ platform: 'win32', locale: 'fr', beta: true });
  await document.fonts.ready;
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  const moreActions = banner.getByRole('button', { name: "Plus d'actions", exact: true });
  await expect.element(moreActions).toBeVisible();
  for (const name of ['Éditeur', 'Terminal', 'Agents'])
    await expect.element(banner.getByRole('button', { name, exact: true })).toBeVisible();
  await expect
    .element(banner.getByRole('button', { name: 'Ressources', exact: true }))
    .not.toBeInTheDocument();

  const header = banner.element();
  const reserve = Number.parseFloat(
    getComputedStyle(header).getPropertyValue('--ok-titlebar-reserve-right'),
  );
  const edge = header.getBoundingClientRect().right - reserve;
  const controls = [...header.querySelectorAll<HTMLElement>('button, a[href], [role="menuitem"]')]
    .filter((control) => control.checkVisibility())
    .map((control) => ({
      name: control.getAttribute('aria-label') || control.textContent?.trim(),
      right: control.getBoundingClientRect().right,
    }));
  expect(controls.filter(({ right }) => right > edge)).toEqual([]);

  await moreActions.click();
  const panel = page.getByRole('dialog', { name: "Plus d'actions", exact: true });
  await panel.getByRole('button', { name: 'Ressources', exact: true }).click();
  await expect.element(page.getByRole('dialog', { name: 'Ressources', exact: true })).toBeVisible();
});

test('on Windows in English at the minimum window size nothing folds, and Resources stays in the bar once', async () => {
  await openHeaderWindow({ platform: 'win32', locale: 'en' });
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  for (const name of ['File', 'Edit', 'View', 'Terminal', 'Window', 'Help'])
    await expect.element(banner.getByRole('menuitem', { name, exact: true })).toBeVisible();
  await document.fonts.ready;
  for (const name of ['Search brain', 'Resources', 'Editor', 'Terminal', 'Agents'])
    await expect.element(banner.getByRole('button', { name, exact: true })).toBeVisible();
  expect(banner.getByRole('button', { name: 'Resources', exact: true }).elements()).toHaveLength(1);
  expect(banner.getByRole('button', { name: 'More actions', exact: true }).query()).toBeNull();
});

test("leaving a brain for Home gives Resources back to the shell's own bar, once", async () => {
  await openHeaderWindow({
    platform: 'darwin',
    locale: 'en',
    viewport: { width: 1280, height: 800 },
  });
  const banner = page.getByRole('banner', { name: 'Application', exact: true });
  await expect.element(banner.getByRole('button', { name: 'Terminal', exact: true })).toBeVisible();

  await desktopWindowRouter().navigate({ to: '/this-device/' });

  await expect
    .poll(() => banner.getByRole('button', { name: 'Terminal', exact: true }).query())
    .toBeNull();
  await expect
    .element(banner.getByRole('button', { name: 'Resources', exact: true }))
    .toBeVisible();
  expect(banner.getByRole('button', { name: 'Resources', exact: true }).elements()).toHaveLength(1);
});

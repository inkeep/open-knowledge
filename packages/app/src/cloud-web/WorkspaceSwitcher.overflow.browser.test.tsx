import { screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectHighlighted } from './switcher-search.test-helper';

const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const TRIGGER = 'Workspace: Docs. Switch workspace';
const FOOTER = /reate workspace/;

function workspaces(count: number) {
  return [
    DOCS,
    ...Array.from({ length: count - 1 }, (_, index) => ({
      workspaceId: `ws_team_${index}`,
      name: `Team ${String(index + 1).padStart(2, '0')}`,
      alias: `team-${index + 1}`,
    })),
  ];
}

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

async function openedMenu() {
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await within(menu).findByRole('menuitem', { name: FOOTER });
  return menu;
}

function scroller(menu: HTMLElement): HTMLElement {
  const row = within(menu).getAllByRole('menuitem')[0];
  for (let node = row?.parentElement; node && node !== menu; node = node.parentElement) {
    if (getComputedStyle(node).overflowY === 'auto') return node;
  }
  throw new Error('the workspace rows sit in no scrolling area');
}

function fullyInside(inner: Element, outer: DOMRect) {
  const box = inner.getBoundingClientRect();
  return box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5;
}

test('with more workspaces than fit, Join or create workspace stays in view while the rows scroll', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const list = scroller(menu);
    expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    const visible = menu.getBoundingClientRect();
    expect(visible.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(fullyInside(within(menu).getByRole('menuitem', { name: FOOTER }), visible)).toBe(true);
    expect(
      fullyInside(
        within(menu).getByRole('menuitem', { name: /Team 29/ }),
        list.getBoundingClientRect(),
      ),
    ).toBe(false);
  });
});

test('the list fades at the bottom while rows sit below it, and stops fading once scrolled to the end', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const list = scroller(await openedMenu());
  const fade = (edge: 'top' | 'bottom') =>
    Number(getComputedStyle(list).getPropertyValue(`--scroll-fade-${edge}`));

  await waitFor(() => {
    expect(fade('top')).toBe(1);
    expect(fade('bottom')).toBe(0);
  });

  list.scrollTop = list.scrollHeight;
  await waitFor(() => {
    expect(fade('top')).toBe(0);
    expect(fade('bottom')).toBe(1);
  });
});

test('the switcher lists a dozen workspaces without scrolling when the window has room', async () => {
  await page.viewport(1280, 1000);
  renderCloudWebAt('/docs', { workspaces: workspaces(12) });

  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const list = scroller(menu);
    expect(list.clientHeight).toBeGreaterThan(300);
    expect(list.scrollHeight).toBeLessThanOrEqual(list.clientHeight);
  });
});

test('on a phone-width screen with many workspaces, Join or create workspace is on screen when the switcher opens', async () => {
  await page.viewport(390, 700);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));

  await userEvent.click(within(drawer).getByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await waitFor(() => {
    const footer = within(menu).getByRole('menuitem', { name: FOOTER }).getBoundingClientRect();
    expect(footer.top).toBeGreaterThanOrEqual(0);
    expect(footer.bottom).toBeLessThanOrEqual(window.innerHeight);
  });
});

test('from the keyboard, Join or create workspace comes after the last workspace', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: workspaces(30) });
  (await screen.findByRole('button', { name: TRIGGER })).focus();

  await userEvent.keyboard('{Enter}');
  const menu = await openedMenu();
  await userEvent.keyboard('{End}');

  await expectHighlighted(menu, FOOTER);
  await userEvent.keyboard('{ArrowUp}');
  await expectHighlighted(menu, /Team 29/);
});

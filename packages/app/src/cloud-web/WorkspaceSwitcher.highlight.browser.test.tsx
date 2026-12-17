import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectHighlighted, expectNothingHighlighted } from './switcher-search.test-helper';
import { renderSignedInSwitcher } from './this-computer-switchers.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const GAMMA = { workspaceId: 'ws_gamma', name: 'Gamma', alias: 'gamma' };
const GLOBEX = { workspaceId: 'ws_globex', name: 'Globex', alias: 'globex' };
const TRIGGER = 'Workspace: Docs. Switch workspace';
const ANY_TRIGGER = /Switch workspace|Choose a workspace/;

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
  await within(menu).findByRole('menuitem', { name: /Globex/ });
  return menu;
}

function currentRows(menu: HTMLElement) {
  return within(menu)
    .getAllByRole('menuitem')
    .filter((item) => item.dataset.current === 'true')
    .map((item) => item.textContent);
}

test('opened with a click, the switcher highlights no row and marks only the current workspace', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  const trigger = await screen.findByRole('button', { name: TRIGGER });

  await userEvent.click(trigger);
  const menu = await openedMenu();

  await expectNothingHighlighted(menu);
  expect(currentRows(menu)).toEqual(['DDocsTeams ProCurrent workspace']);
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
});

test('opened from the keyboard, the switcher highlights its first row and the arrow keys move the highlight', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  (await screen.findByRole('button', { name: TRIGGER })).focus();

  await userEvent.keyboard('{Enter}');
  const menu = await openedMenu();

  await expectHighlighted(menu, /Acme/);
  await userEvent.keyboard('{ArrowDown}');
  await expectHighlighted(menu, /Docs/);
});

test('on a phone-width screen, a click opens the switcher inside the screen with no row highlighted', async () => {
  await page.viewport(390, 844);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  await userEvent.click(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));

  await userEvent.click(await within(drawer).findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await expectNothingHighlighted(menu);
  expect(currentRows(menu)).toEqual(['DDocsTeams ProCurrent workspace']);
  await waitFor(() => {
    const box = menu.getBoundingClientRect();
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(window.innerWidth);
  });
});

test('typing the start of a workspace name highlights that workspace', async () => {
  await page.viewport(1280, 800);
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GAMMA, GLOBEX] });
  await userEvent.click(await screen.findByRole('button', { name: TRIGGER }));
  const menu = await openedMenu();

  await userEvent.keyboard('gl');

  await expectHighlighted(menu, /Globex/);
});

test('a reopened switcher says Loading again, not Still loading, while the workspaces load', async () => {
  await page.viewport(1280, 800);
  let release = () => {};
  renderSignedInSwitcher({
    api: { workspaces: [ACME, DOCS, GLOBEX] },
    prepare: (fake) => {
      release = fake.hold('workspaces.list').release;
    },
  });
  onTestFinished(() => release());
  const trigger = await screen.findByRole('button', { name: ANY_TRIGGER });
  const statuses = () => screen.getAllByRole('status').map((status) => status.textContent);
  await userEvent.click(trigger);
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await waitFor(() => expect(menu).toHaveFocus());
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(statuses()).toContain('Still loading workspaces'));

  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu', { name: 'Switch workspace' })).toBeNull());
  await userEvent.click(trigger);
  await screen.findByRole('menu', { name: 'Switch workspace' });

  await waitFor(() => expect(statuses()).toContain('Loading'));
  expect(statuses()).not.toContain('Still loading workspaces');
});

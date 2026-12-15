import { screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, handbook } from './settings-search.test-helper';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(390, 480);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
});

afterEach(cleanupCloudWeb);

test('at phone width choosing a whole section opens its page with that section in view', async () => {
  const { shownAt } = renderCloudWebAt('/acme/~/settings/storage', {
    workspaces: [ACME],
    brains: [handbook('owner')],
  });
  await shownAt('/acme/~/settings/storage');
  await screen.findByRole('heading', { level: 1, name: 'Storage' });

  await userEvent.click(screen.getByRole('button', { name: 'Workspace sidebar' }));
  const menu = await screen.findByRole('dialog', { name: 'Workspace' });
  await userEvent.type(
    await within(menu).findByRole('searchbox', { name: 'Search settings' }),
    'sessions',
  );
  const listed = await within(menu).findByRole('list', { name: 'Matching settings' });
  await userEvent.click(
    await within(listed).findByRole('button', { name: 'Sessions', description: 'You › Profile' }),
  );

  await shownAt('/~/account/profile');
  const sessions = await screen.findByRole('region', { name: 'Sessions' });
  const scroller = sessions.closest('main');
  if (scroller === null) throw new Error('The Profile page has no scrolling main pane.');
  await waitFor(() => {
    const box = sessions.getBoundingClientRect();
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(box.top).toBeGreaterThanOrEqual(0);
    expect(box.top).toBeLessThan(window.innerHeight);
  });
});

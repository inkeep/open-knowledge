import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { expectNothingHighlighted } from './switcher-search.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const DOCS = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };
const GLOBEX = { workspaceId: 'ws_globex', name: 'Globex', alias: 'globex' };

afterEach(() => {
  try {
    cleanupCloudWeb();
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

test('on a phone, a tap opens the switcher with no row highlighted and only the current workspace marked', async () => {
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await page.viewport(390, 844);
  await waitFor(() => expect(window.matchMedia('(width < 48rem)').matches).toBe(true));
  renderCloudWebAt('/docs', { workspaces: [ACME, DOCS, GLOBEX] });
  await tapElementCenter(
    await screen.findByRole('button', { name: 'Workspace sidebar', hidden: true }),
  );
  const drawer = await screen.findByRole('dialog', { name: 'Workspace' });
  await waitFor(() => expect(drawer.getBoundingClientRect().left).toBe(0));

  await tapElementCenter(
    await within(drawer).findByRole('button', { name: 'Workspace: Docs. Switch workspace' }),
  );
  const menu = await screen.findByRole('menu', { name: 'Switch workspace' });
  await within(menu).findByRole('menuitem', { name: /Globex/ });

  await expectNothingHighlighted(menu);
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .filter((item) => item.dataset.current === 'true')
      .map((item) => item.textContent),
  ).toEqual(['DDocsTeams ProCurrent workspace']);
});

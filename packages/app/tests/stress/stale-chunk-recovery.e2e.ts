import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const GRAPH_PANEL_CHUNK = '**/GraphPanel.tsx*';

async function withholdChunk(page: Page, glob: string): Promise<void> {
  await page.route(glob, (route) => route.abort('failed'));
}

const appShellCrashScreen = (page: Page) => page.locator('[data-slot="app-error-boundary"]');

test.describe('a build chunk this deployment can no longer serve', () => {
  test('a graph panel chunk failure offers a working reload inside the panel', async ({
    page,
    api,
  }) => {
    const documentPath = `stale-chunk-${randomUUID().slice(0, 8)}`;
    await api.createPage(`${documentPath}.md`);
    await api.replaceDoc(documentPath, '# Stale chunk\n\nBody.');

    let documentRequests = 0;
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests += 1;
      }
    });

    await withholdChunk(page, GRAPH_PANEL_CHUNK);
    await page.goto(`/#/${documentPath}.md`);
    await page.getByRole('tab', { name: 'Graph' }).click();

    const panelFailure = page.getByRole('tabpanel', { name: 'Graph' }).getByRole('alert');
    await expect(panelFailure).toContainText("Couldn't load part of the app");
    const reload = panelFailure.getByRole('button', { name: /reload/i });
    await expect(reload).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Graph' })).toBeVisible();
    await expect(appShellCrashScreen(page)).toBeHidden();

    const requestsBeforeReload = documentRequests;
    await page.unroute(GRAPH_PANEL_CHUNK);
    await reload.click();
    await expect.poll(() => documentRequests).toBeGreaterThan(requestsBeforeReload);
    await expect(page.getByRole('heading', { name: 'Stale chunk', exact: true })).toBeVisible();
  });
});

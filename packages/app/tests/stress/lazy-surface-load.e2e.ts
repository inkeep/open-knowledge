import { randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import { expect, test } from './_helpers';

const PALETTE_MODULE = /\/src\/components\/CommandPalette\.tsx(?:$|\?)/;
const LINKS_MODULE = /\/src\/components\/LinksPanel\.tsx(?:$|\?)/;
const PALETTE_PLACEHOLDER = 'Search files, folders, or commands';
const CHUNK_FAILURE_TITLE = "Couldn't load part of the app";
const NEWER_VERSION = 'newer version';
const OFFLINE_SUMMARY = 'You appear to be offline. Check your connection and try again.';
const APP_CRASH_SCREEN = '[data-slot="app-error-boundary"]';
const LOADING = 'lazy-surface-loading';

type SeedDocs = (docs: { name: string; markdown: string }[]) => Promise<unknown>;

const notFound = (route: Route) =>
  route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'Not Found' });

function heldUntilReleased(): { answer: (route: Route) => Promise<void>; release: () => void } {
  const released = Promise.withResolvers<void>();
  return {
    answer: async (route) => {
      await released.promise;
      await route.continue();
    },
    release: () => released.resolve(),
  };
}

async function openHub(page: Page, seedDocs: SeedDocs): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const hub = `lazy-hub-${suffix}`;
  await seedDocs([
    { name: `lazy-spoke-${suffix}`, markdown: '# Lazy spoke\n\nThe far end.\n' },
    {
      name: hub,
      markdown: `# Lazy hub\n\nThe hub page links onward. See [[lazy-spoke-${suffix}]].\n`,
    },
  ]);
  await page.goto(`/#/${hub}.md`);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
    'The hub page links onward.',
    { timeout: 30_000 },
  );
}

async function recordStatusRegionMounts(page: Page): Promise<void> {
  await page.evaluate(() => {
    const mounts = new Map<Element, string>();
    Object.assign(window, { __statusRegionMounts: mounts });
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          const regions = node.matches('[role="status"]')
            ? [node]
            : [...node.querySelectorAll('[role="status"]')];
          for (const region of regions) mounts.set(region, region.textContent ?? '');
        }
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
}

function textWhenRegionMounted(page: Page, scope: string): Promise<string> {
  return page.evaluate((scopeSelector) => {
    const loading = document
      .querySelector(scopeSelector)
      ?.querySelector('[data-testid="lazy-surface-loading"]');
    const region = loading?.closest('[role="status"]');
    const mounts = (window as unknown as { __statusRegionMounts: Map<Element, string> })
      .__statusRegionMounts;
    if (region === null || region === undefined) return 'no status region';
    return mounts.get(region) ?? 'mounted before the observer';
  }, scope);
}

const searchButton = (page: Page) =>
  page.getByRole('banner').getByRole('button', { name: /^Search(\s|$)/ });

test('a dialog and a panel still downloading show only a spinner in place, then their content', async ({
  page,
  api,
}) => {
  const palette = heldUntilReleased();
  const links = heldUntilReleased();
  await page.route(PALETTE_MODULE, palette.answer);
  await page.route(LINKS_MODULE, links.answer);
  await openHub(page, api.seedDocs);
  await recordStatusRegionMounts(page);

  await searchButton(page).click();
  const dialogLoading = page.getByTestId(LOADING);
  await expect(dialogLoading).toBeVisible();
  expect(await textWhenRegionMounted(page, 'body')).toBe('');
  await expect(page.getByRole('status').filter({ has: dialogLoading })).toHaveText('Loading');
  await expect(dialogLoading.getByText('Loading')).toHaveClass(/sr-only/);
  palette.release();
  await expect(page.getByPlaceholder(PALETTE_PLACEHOLDER)).toBeFocused();
  await expect(dialogLoading).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByPlaceholder(PALETTE_PLACEHOLDER)).toBeHidden();

  await page.locator('#tab-links').click();
  const panelLoading = page.locator('#panel-links').getByTestId(LOADING);
  await expect(panelLoading).toBeVisible();
  expect(await textWhenRegionMounted(page, '#panel-links')).toBe('');
  links.release();
  await expect(page.locator('#panel-links').getByText('Lazy spoke', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(panelLoading).toHaveCount(0);
});

test('a dialog whose code cannot load offers Reload in a dialog, and Escape gives focus back to its trigger', async ({
  page,
  api,
}) => {
  await page.route(PALETTE_MODULE, notFound);
  await openHub(page, api.seedDocs);

  const trigger = searchButton(page);
  await trigger.click();
  const failure = page.getByRole('dialog', { name: CHUNK_FAILURE_TITLE });
  await expect(failure).toContainText(NEWER_VERSION);
  await expect(failure.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(page.locator(APP_CRASH_SCREEN)).toHaveCount(0);

  await page.keyboard.press('Escape');
  await expect(failure).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(failure).toBeVisible();
});

test('a panel whose code cannot load offers Reload in place, and the other tabs keep working', async ({
  page,
  api,
}) => {
  await page.route(LINKS_MODULE, notFound);
  await openHub(page, api.seedDocs);

  await page.locator('#tab-links').click();
  const failure = page.locator('#panel-links').getByRole('alert');
  await expect(failure).toContainText(CHUNK_FAILURE_TITLE);
  await expect(failure).toContainText(NEWER_VERSION);
  await expect(failure.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(page.locator(APP_CRASH_SCREEN)).toHaveCount(0);

  await page.locator('#tab-outline').click();
  await expect(page.locator('#panel-outline').getByText('Lazy hub', { exact: true })).toBeVisible();
});

test('a dialog and a panel that cannot load while the device is offline say it is offline', async ({
  page,
  api,
}) => {
  await openHub(page, api.seedDocs);
  await page.context().setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);

    await searchButton(page).click();
    const failure = page.getByRole('dialog', { name: CHUNK_FAILURE_TITLE });
    await expect(failure).toContainText(OFFLINE_SUMMARY);
    await expect(failure).not.toContainText(NEWER_VERSION);
    await page.keyboard.press('Escape');
    await expect(failure).toBeHidden();

    await page.locator('#tab-links').click();
    const panelFailure = page.locator('#panel-links').getByRole('alert');
    await expect(panelFailure).toContainText(OFFLINE_SUMMARY);
    await expect(panelFailure).not.toContainText(NEWER_VERSION);
  } finally {
    await page.context().setOffline(false);
  }
});

test('a dialog whose download failed on hover still opens on click', async ({ page, api }) => {
  let answered = 0;
  await page.route(PALETTE_MODULE, async (route) => {
    answered += 1;
    if (answered === 1) await notFound(route);
    else await route.continue();
  });
  await openHub(page, api.seedDocs);

  await searchButton(page).hover();
  await expect.poll(() => answered).toBe(1);
  await searchButton(page).click();

  await expect(page.getByPlaceholder(PALETTE_PLACEHOLDER)).toBeFocused();
  await expect(page.getByRole('dialog', { name: CHUNK_FAILURE_TITLE })).toHaveCount(0);
});

test('a dialog whose code loads but throws reaches the app error screen, not the stale-download message', async ({
  page,
  api,
}) => {
  await page.route(PALETTE_MODULE, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: "throw new Error('palette setup broke ZEBRA-4412');",
    }),
  );
  await openHub(page, api.seedDocs);

  await searchButton(page).click();

  await expect(page.locator(APP_CRASH_SCREEN)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('lazy-surface-load-error')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: CHUNK_FAILURE_TITLE })).toHaveCount(0);
});

test('a command picked in the palette opens its dialog after the palette closes', async ({
  page,
  api,
}) => {
  await openHub(page, api.seedDocs);

  await searchButton(page).click();
  await expect(page.getByPlaceholder(PALETTE_PLACEHOLDER)).toBeFocused();
  await page.getByRole('option', { name: /^New file/ }).click();

  await expect(page.getByPlaceholder(PALETTE_PLACEHOLDER)).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'New file' })).toBeVisible();
});

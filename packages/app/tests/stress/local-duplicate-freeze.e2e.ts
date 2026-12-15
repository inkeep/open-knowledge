import { expect, test } from './_helpers/fixtures.ts';

const DUPLICATE_HINT = 'Unavailable on this server';

test('QA-014 — Duplicate stays offered and actionable on a disk-backed server', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto('/');

  const row = page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: 'test-doc.md', exact: true });
  await row.waitFor({ state: 'visible', timeout: 60_000 });
  await row.click({ button: 'right' });

  const dup = page.getByRole('menuitem', { name: /Duplicate/i }).first();
  await dup.waitFor({ state: 'visible', timeout: 15_000 });

  await expect(dup).toBeEnabled();
  await expect(dup).not.toContainText(DUPLICATE_HINT);
});

test('QA-009 (scope pin) — the palette Duplicate row is desktop-only, so web sees no row at all', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.goto('/');

  const row = page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: 'test-doc.md', exact: true });
  await row.waitFor({ state: 'visible', timeout: 60_000 });
  await row.click();

  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.locator('[data-slot="command-list"]')).toBeVisible({ timeout: 15_000 });
  await page.locator('[data-slot="command-input"]').fill('duplicate');

  await expect(page.getByTestId('command-palette-duplicate')).toHaveCount(0);
});

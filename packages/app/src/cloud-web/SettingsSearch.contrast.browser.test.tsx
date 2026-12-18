import { within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { THEME_CASES, withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../tests/foundation/theme-contrast.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  ACME,
  handbook,
  resultsSettled,
  searchFor,
  sidebarLink,
} from './settings-search.test-helper';

withAppStylesheet();

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

const DEFAULT_THEME_CASES = THEME_CASES.filter((theme) => theme.id === 'default');

describe.each(DEFAULT_THEME_CASES)('in the $id $kind theme', (theme) => {
  test('dimmed pages and highlighted words keep 4.5:1 text contrast', async () => {
    const palette =
      theme.kind === 'dark' ? 'appearance.colorThemeDark' : 'appearance.colorThemeLight';
    const shell = renderCloudWebAt('/acme/~/settings/general', {
      workspaces: [ACME],
      brains: [handbook('owner')],
      settings: { 'appearance.theme': theme.kind, [palette]: theme.id },
      themeProvider: true,
    });
    await shell.shownAt('/acme/~/settings/general');
    await expect
      .element(page.getByRole('heading', { level: 1, name: 'General', exact: true }))
      .toBeVisible();
    const root = document.documentElement;
    await vi.waitFor(() => {
      expect(root.dataset.colorTheme).toBe(theme.id === 'default' ? undefined : theme.id);
      expect(root.classList.contains('dark')).toBe(theme.kind === 'dark');
    });

    await searchFor('tab');
    const pane = await resultsSettled();
    await settleAnimations();

    const marks = [...pane.querySelectorAll('[data-slot="settings-search-match"]')];
    expect(marks.length).toBeGreaterThanOrEqual(2);
    for (const mark of marks) expect(textMeasurement(mark).ratio).toBeGreaterThanOrEqual(4.5);
    const dimmed = within(sidebarLink('Members')).getByText('Members');
    expect(textMeasurement(dimmed).ratio).toBeGreaterThanOrEqual(4.5);
  });
});

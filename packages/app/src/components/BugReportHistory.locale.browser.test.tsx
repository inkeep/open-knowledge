import type { OkBugReportListRow } from '@inkeep/openknowledge-core';
import { act, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { i18n } from '@/lib/i18n';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BugReportHistoryList } from './BugReportHistory';

const CREATED_AT = '2026-07-15T18:30:00.000Z';
const DATE_FORMAT = { dateStyle: 'medium', timeStyle: 'short' } as const;

const ROW: OkBugReportListRow = {
  id: 'report-1',
  createdAt: CREATED_AT,
  bundleLevel: 'standard',
  state: 'generated',
  zipBytes: 4096,
  zipDeleted: false,
  zipExists: true,
  systemWide: false,
  projectSlug: 'demo',
  attemptsCount: 0,
  zipPath: '/Users/tester/.openknowledge/bug-reports/report-1',
  retryable: true,
  degraded: false,
};

function formatTimestamp(locale: string): string {
  return new Intl.DateTimeFormat(locale, DATE_FORMAT).format(new Date(CREATED_AT));
}

describe('bug-report timestamps follow the selected interface language', () => {
  test('renders the date in the active locale, and a different locale moves it', async ({
    onTestFinished,
  }) => {
    const originalLocale = i18n.locale;
    onTestFinished(() => {
      vi.unstubAllGlobals();
      i18n.activate(originalLocale);
    });
    vi.stubGlobal('okDesktop', {
      bugReport: {
        list: async () => ({ ok: true, reports: [ROW] }),
      },
    });
    i18n.activate('en');
    renderWithI18n(<BugReportHistoryList />);
    const english = formatTimestamp('en');
    const spanish = formatTimestamp('es');
    expect(spanish).not.toBe(english);
    await expect.element(page.getByText(english, { exact: true })).toBeVisible();

    await act(() => dynamicActivate('es'));

    await expect.element(page.getByText(spanish, { exact: true })).toBeVisible();
    expect(screen.queryByText(english, { exact: true })).toBeNull();
  });
});

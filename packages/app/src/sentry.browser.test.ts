import { afterAll, beforeAll, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import {
  expectNoCanaryPageName,
  sentErrors,
  sentTransactions,
} from './sentry-envelopes.test-helper';

beforeAll(() => commands.sentryPageLoad('prepare'));
afterAll(() => commands.sentryPageLoad('dispose'));

test('reports the page load and a later error to Sentry with their timings and breadcrumbs, and no page name', async () => {
  const report = await commands.sentryPageLoad('after-tracing');
  expect(report.largestPaintSeen).toBe(true);
  expect(report.stallSeen).toBe(true);
  expect(sentTransactions(report.envelopes)).toHaveLength(1);
  expect(sentErrors(report.envelopes)).toHaveLength(2);

  const [pageLoad] = sentTransactions(report.envelopes);
  expect(pageLoad.contexts.trace.op).toBe('pageload');
  expect(pageLoad.transaction).toBe('/:workspace/:brain');
  for (const vital of ['fcp', 'lcp', 'ttfb', 'cls']) {
    expect(pageLoad.measurements?.[vital]?.value).toBeGreaterThan(0);
  }
  for (const name of ['ok.startup.page_list_ready', 'ok.startup.first_content']) {
    expect(pageLoad.measurements?.[name]?.unit).toBe('millisecond');
    expect(pageLoad.measurements?.[name]?.value).toBeGreaterThanOrEqual(report.beforeMarks - 5);
    expect(pageLoad.measurements?.[name]?.value).toBeLessThanOrEqual(report.afterMarks + 5);
  }
  expect(pageLoad.spans.map((span) => span.op)).toContain('ui.long_animation_frame');

  const [errorEvent, syncError] = sentErrors(report.envelopes);
  expect(syncError?.exception.values[0]?.value).toBe('[redacted] (Error)');
  expect(errorEvent.exception.values[0]?.value).toBe('[redacted] (Error)');
  expect(errorEvent.request?.url).toBe(`${report.origin}/invitations/:id`);
  expect(errorEvent.environment).toBe('production');
  expect(errorEvent.tags?.service).toBe('web');
  expect(errorEvent.breadcrumbs.map((breadcrumb) => breadcrumb.category)).toEqual(
    expect.arrayContaining(['navigation', 'ui.click', 'console']),
  );
  expect(
    errorEvent.breadcrumbs.find((breadcrumb) => breadcrumb.category === 'ui.click')?.message,
  ).toMatch(/button\.open-page$/);

  expectNoCanaryPageName(report.envelopes);
});

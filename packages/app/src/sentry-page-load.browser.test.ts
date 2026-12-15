import { afterAll, beforeAll, expect, test } from 'vitest';
import { commands } from 'vitest/browser';
import { expectNoCanaryPageName, sentTransactions } from './sentry-envelopes.test-helper';

beforeAll(() => commands.sentryPageLoad('prepare'));
afterAll(() => commands.sentryPageLoad('dispose'));

test('a page that shows its content before tracing loads still reports vitals and stalls, ending at first content', async () => {
  const report = await commands.sentryPageLoad('before-tracing');
  expect(report.largestPaintSeen).toBe(true);
  expect(report.stallSeen).toBe(true);
  expect(sentTransactions(report.envelopes)).toHaveLength(1);

  const [pageLoad] = sentTransactions(report.envelopes);
  expect(pageLoad.contexts.trace.op).toBe('pageload');
  for (const vital of ['fcp', 'lcp', 'ttfb']) {
    expect(pageLoad.measurements?.[vital]?.value).toBeGreaterThan(0);
  }
  expect(pageLoad.spans.map((span) => span.op)).toContain('ui.long_animation_frame');
  const firstContentAt = pageLoad.measurements?.['ok.startup.first_content']?.value ?? Number.NaN;
  expect(pageLoad.timestamp * 1000).toBeCloseTo(report.timeOrigin + firstContentAt, -1);
  expectNoCanaryPageName(report.envelopes);
});

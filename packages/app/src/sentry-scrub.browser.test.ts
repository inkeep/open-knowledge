import * as Sentry from '@sentry/react';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { firstContent, pageListReady } from '@/lib/perf/startup-marks';
import { sentErrors, sentTransactions } from './sentry-envelopes.test-helper';
import { userAgentFamily } from './sentry-scrub';

const sent = vi.hoisted(() => ({ envelopes: [] as unknown[] }));

vi.mock('@sentry/react', async (importOriginal) => {
  const { withStubTransport } = await import('./sentry-envelopes.test-helper');
  return withStubTransport(await importOriginal(), sent.envelopes);
});

const DOCUMENT_ROUTE = '#/secret-plans/q3-roadmap.md';
const PAGE_TITLE = 'Open q3-roadmap in a new tab';
const DOCUMENT_TEXT = 'Acquire Initech before the Q3 board meeting';
const SECRETS = ['secret-plans', 'q3-roadmap', 'Initech', PAGE_TITLE];
const originalUrl = location.href;

interface WireEvent {
  message?: string;
  extra?: unknown;
  request?: { url?: string; headers?: Record<string, string> };
  exception?: { values?: { type?: string; value?: string }[] };
  breadcrumbs?: { category?: string; message?: string; data?: Record<string, unknown> }[];
}

beforeAll(() => {
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_TELEMETRY_DEBUG', 'true');
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', '1');
});

afterAll(() => {
  vi.unstubAllEnvs();
  history.replaceState(null, '', originalUrl);
  document.body.replaceChildren();
});

function captureThrown(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    Sentry.captureException(error);
  }
}

test('a page load and later errors on a document route reach Sentry with no route, page name, clicked element or document text', async () => {
  const preview = vi.spyOn(console, 'dir').mockImplementation(() => {});
  onTestFinished(() => preview.mockRestore());
  history.replaceState(null, '', `/${DOCUMENT_ROUTE}`);
  (await import('./sentry')).setSentrySignedIn(true);
  await expect
    .poll(() => Sentry.getClient()?.getIntegrationByName('BrowserTracing'), { timeout: 4_000 })
    .toBeDefined();
  pageListReady();
  firstContent();
  await expect.poll(() => sentTransactions(sent.envelopes).length, { timeout: 4_000 }).toBe(1);

  const link = document.createElement('a');
  link.id = 'q3-roadmap';
  link.className = 'language-q3-roadmap';
  link.title = PAGE_TITLE;
  link.textContent = 'Q3 roadmap';
  document.body.append(link);
  await userEvent.click(link);
  console.info(`Opened ${DOCUMENT_TEXT}`);
  Sentry.captureException(
    new Error(`Could not save "${DOCUMENT_TEXT}"`, {
      cause: new Error(`while reading ${DOCUMENT_ROUTE}\n    at secret-plans/q3-roadmap.md:1:1`),
    }),
  );
  captureThrown(() => JSON.parse(DOCUMENT_TEXT));
  captureThrown(() => JSON.parse('null').documentPath);
  Sentry.captureMessage(`Saved ${DOCUMENT_TEXT}`);
  await expect.poll(() => sentErrors(sent.envelopes).length, { timeout: 4_000 }).toBe(4);

  const wire = JSON.stringify(sent.envelopes);
  expect(preview).toHaveBeenCalledWith({ sentry: expect.objectContaining({ transaction: '/' }) });
  expect(preview).toHaveBeenCalledWith({
    sentry: expect.objectContaining({ message: '[redacted]' }),
  });
  const previews = JSON.stringify(preview.mock.calls);
  for (const secret of SECRETS) {
    expect(wire, secret).not.toContain(secret);
    expect(previews, secret).not.toContain(secret);
  }

  const [pageLoad] = sentTransactions(sent.envelopes);
  const pageLoadWire = JSON.stringify(pageLoad);
  expect(pageLoad?.transaction).toBe('/');
  expect(pageLoadWire).not.toContain('#/');
  expect(pageLoadWire).not.toContain('%23');

  const [saveError, parseError, readError, message] = sentErrors(sent.envelopes) as WireEvent[];
  expect(saveError?.exception?.values?.map(({ type, value }) => ({ type, value }))).toEqual([
    { type: 'Error', value: '[redacted] (Error)' },
    { type: 'Error', value: '[redacted] (Error)' },
  ]);
  expect(parseError?.exception?.values?.[0]?.value).toBe('[redacted] (SyntaxError)');
  expect(readError?.exception?.values?.[0]?.value).toBe(
    "Cannot read properties of null (reading 'documentPath')",
  );
  expect(message?.message).toBe('[redacted]');
  expect(saveError?.extra).toBeUndefined();
  expect(saveError?.request?.url).toBe(`${location.origin}/`);
  expect(saveError?.request?.headers?.['User-Agent']).toBe(userAgentFamily(navigator.userAgent));
  expect(saveError?.request?.headers?.['User-Agent']).toMatch(/^Chrome\//);
  expect(saveError?.breadcrumbs?.find(({ category }) => category === 'ui.click')?.message).toMatch(
    /^html > body > a(?:\.|$)/,
  );
  expect(wire).not.toContain(navigator.userAgent);
});

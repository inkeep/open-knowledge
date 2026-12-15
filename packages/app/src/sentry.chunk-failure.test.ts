import * as Sentry from '@sentry/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@sentry/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sentry/react')>()),
  init: vi.fn(),
  captureException: vi.fn(),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  vi.stubGlobal('document', { readyState: 'complete' });
});

afterEach(() => {
  vi.doUnmock('./sentry-page-load');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('only warns when the page-load tracing chunk cannot be loaded', async () => {
  vi.doMock('./sentry-page-load', () => {
    throw new Error('Failed to fetch dynamically imported module');
  });
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await import('./sentry-sdk');
  await vi.waitFor(() =>
    expect(consoleWarn).toHaveBeenCalledWith(
      '[sentry] Page-load tracing could not load',
      expect.any(Error),
    ),
  );
  expect(Sentry.captureException).not.toHaveBeenCalled();
  consoleWarn.mockRestore();
});

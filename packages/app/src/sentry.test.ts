import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  setReportingEnabled: vi.fn<(enabled: boolean) => void>(),
  reactErrorHandlers: {
    onCaughtError: vi.fn(),
    onUncaughtError: vi.fn(),
    onRecoverableError: vi.fn(),
  },
}));

vi.mock('./sentry-sdk', () => ({
  setReportingEnabled: sdk.setReportingEnabled,
  reactErrorHandlers: sdk.reactErrorHandlers,
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubGlobal('window', {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test.each([
  ['without a DSN', () => vi.stubEnv('VITE_SENTRY_DSN', undefined)],
  ['on desktop', () => vi.stubGlobal('window', { okDesktop: {} })],
])('never loads Sentry %s, even after sign-in', async (_case, configure) => {
  configure();
  const { sentryRootOptions, setSentrySignedIn } = await import('./sentry');
  setSentrySignedIn(true);
  await vi.dynamicImportSettled();
  expect(sdk.setReportingEnabled).not.toHaveBeenCalled();
  expect(sentryRootOptions).toBeUndefined();
});

test('does not load Sentry before sign-in, and React errors go to the console and the page', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const reportError = vi.fn();
  vi.stubGlobal('reportError', reportError);
  const { sentryRootOptions, setSentrySignedIn } = await import('./sentry');
  setSentrySignedIn(false);
  const caught = new Error('caught render failure');
  const uncaught = new Error('uncaught render failure');
  const recoverable = new Error('recoverable hydration failure');
  sentryRootOptions?.onCaughtError?.(caught, { componentStack: '' });
  sentryRootOptions?.onUncaughtError?.(uncaught, { componentStack: '' });
  sentryRootOptions?.onRecoverableError?.(recoverable, { componentStack: '' });
  await vi.dynamicImportSettled();
  expect(sdk.setReportingEnabled).not.toHaveBeenCalled();
  expect(consoleError).toHaveBeenCalledWith(caught);
  expect(reportError.mock.calls).toEqual([[uncaught], [recoverable]]);
  consoleError.mockRestore();
});

test('loads Sentry once on sign-in, then turns reporting off and on with the account', async () => {
  const { sentryRootOptions, setSentrySignedIn } = await import('./sentry');
  setSentrySignedIn(true);
  await vi.waitFor(() => expect(sdk.setReportingEnabled).toHaveBeenCalled());
  setSentrySignedIn(false);
  setSentrySignedIn(true);
  await vi.dynamicImportSettled();
  expect(sdk.setReportingEnabled.mock.calls).toEqual([[true], [false], [true]]);

  const caught = new Error('caught render failure');
  sentryRootOptions?.onCaughtError?.(caught, { componentStack: '' });
  expect(sdk.reactErrorHandlers.onCaughtError).toHaveBeenCalledWith(caught, { componentStack: '' });
});

test('keeps reporting off when the account signs out while Sentry is still loading', async () => {
  const { setSentrySignedIn } = await import('./sentry');
  setSentrySignedIn(true);
  setSentrySignedIn(false);
  await vi.waitFor(() => expect(sdk.setReportingEnabled).toHaveBeenCalled());
  expect(sdk.setReportingEnabled.mock.calls).toEqual([[false]]);
});

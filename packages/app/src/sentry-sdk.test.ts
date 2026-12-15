import * as Sentry from '@sentry/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as actualPageLoad from './sentry-page-load';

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
  vi.stubGlobal('document', { readyState: 'loading' });
});

afterEach(() => {
  vi.doUnmock('./sentry-page-load');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test.each(['local', 'staging', 'production'] as const)(
  'initializes the SDK for %s',
  async (environment) => {
    vi.stubEnv('VITE_SENTRY_ENVIRONMENT', environment);
    vi.stubEnv('VITE_SENTRY_RELEASE', 'browser-release');
    await import('./sentry-sdk');
    expect(Sentry.init).toHaveBeenCalledExactlyOnceWith({
      dsn: 'https://public@sentry.test/1',
      environment,
      release: 'browser-release',
      initialScope: { tags: { service: 'web' } },
      tracesSampleRate: 0.1,
      tracePropagationTargets: [],
      traceLifecycle: 'static',
      ignoreSpans: [{ op: /^resource\.(?!(?:script|link|css)$)/ }],
      beforeSend: expect.any(Function),
      beforeBreadcrumb: expect.any(Function),
      dataCollection: {
        userInfo: false,
        cookies: false,
        httpHeaders: { request: { allow: ['user-agent'] }, response: false },
        httpBodies: [],
        urlQueryParams: false,
        databaseQueryData: false,
        queues: false,
        stackFrameVariables: false,
        graphQL: { document: false, variables: false },
        genAI: { inputs: false, outputs: false },
        mcp: { inputs: false, outputs: false },
      },
    });
  },
);

test.each([
  ['0.25', 0.25],
  ['0', 0],
  ['', 0.1],
])('reads the trace sample rate %j from the build as %d', async (configured, expected) => {
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', configured);
  await import('./sentry-sdk');
  expect(Sentry.init).toHaveBeenCalledWith(expect.objectContaining({ tracesSampleRate: expected }));
});

async function eventsSentWhile(report: () => void): Promise<Sentry.ErrorEvent[]> {
  const sent: Sentry.ErrorEvent[] = [];
  const client = new Sentry.BrowserClient({
    dsn: 'https://public@sentry.test/1',
    integrations: [],
    sendClientReports: false,
    stackParser: Sentry.defaultStackParser,
    transport: (options) => Sentry.createTransport(options, async () => ({})),
    beforeSend: (event) => {
      sent.push(event);
      return null;
    },
  });
  Sentry.getCurrentScope().setClient(client);
  onTestFinished(() => Sentry.getCurrentScope().setClient(undefined));
  report();
  await client.flush(1000);
  return sent;
}

test.each([
  'DocumentNotFoundError',
  'SyncPageSizeError',
  'SyncCapacityError',
  'SyncNotTextError',
  'ClientOutdatedError',
] as const)(
  'keeps a caught %s, a page state the boundary explains, out of Sentry while still reporting other caught render errors',
  async (refusal) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const { reactErrorHandlers } = await import('./sentry-sdk');
    const refusals = await import('./editor/document-refusals');
    const refused = new refusals[refusal]('.ok/config.yml');
    const broken = new Error('caught render failure');
    const sent = await eventsSentWhile(() => {
      reactErrorHandlers.onCaughtError(refused, { componentStack: '' });
      reactErrorHandlers.onCaughtError(broken, { componentStack: '' });
    });
    expect(sent.map((event) => event.exception?.values?.[0]?.type)).toEqual(['Error']);
    expect(consoleError.mock.calls).toEqual([[refused], [broken]]);
  },
);

function grouping(event: Sentry.ErrorEvent) {
  return {
    message: event.exception?.values?.at(-1)?.value,
    fingerprint: event.fingerprint,
    failure: event.tags?.failure,
    level: event.level,
  };
}

test.each([
  [
    'Vite CSS preload',
    () => new Error('Unable to preload CSS for /assets/TimelineDiffPane-BrwZkGdG.css'),
  ],
  [
    'Chromium stale build',
    () =>
      new TypeError(
        'Failed to fetch dynamically imported module: https://app.test/assets/Panel-x1.js',
      ),
  ],
])(
  'reports a caught %s failure under one fixed fingerprint, leaving other caught errors grouped by stack',
  async (_shape, createFailure) => {
    const failure = createFailure();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => consoleError.mockRestore());
    const { reactErrorHandlers } = await import('./sentry-sdk');
    const sent = await eventsSentWhile(() => {
      reactErrorHandlers.onCaughtError(failure, { componentStack: '' });
      reactErrorHandlers.onCaughtError(new Error('caught render failure'), {
        componentStack: '',
      });
    });
    expect(sent.map(grouping)).toEqual([
      {
        message: failure.message,
        fingerprint: ['chunk-load-error'],
        failure: 'chunk-load',
        level: 'error',
      },
      {
        message: 'caught render failure',
        fingerprint: undefined,
        failure: undefined,
        level: 'error',
      },
    ]);
  },
);

test('keeps default grouping for a caught sync timeout whose page name reads like a chunk-load failure', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => consoleError.mockRestore());
  const { reactErrorHandlers } = await import('./sentry-sdk');
  const { SyncTimeoutError } = await import('./editor/sync-promise');
  const timeout = new SyncTimeoutError(
    'Failed to fetch dynamically imported module notes.md',
    10_000,
    'none',
  );
  const sent = await eventsSentWhile(() => {
    reactErrorHandlers.onCaughtError(timeout, { componentStack: '' });
  });
  expect(sent.map(grouping)).toEqual([
    { message: timeout.message, fingerprint: undefined, failure: undefined, level: 'error' },
  ]);
});

test('still reports a caught access refusal to Sentry', async () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => consoleError.mockRestore());
  const { reactErrorHandlers } = await import('./sentry-sdk');
  const { SyncAccessError } = await import('./editor/sync-promise');
  const sent = await eventsSentWhile(() => {
    reactErrorHandlers.onCaughtError(new SyncAccessError('docs/private'), {
      componentStack: '',
    });
  });
  expect(sent.map((event) => event.exception?.values?.[0]?.type)).toEqual(['SyncAccessError']);
});

test('reports an error thrown while page-load tracing starts to Sentry, not only to the console', async () => {
  vi.stubGlobal('document', { readyState: 'complete' });
  const failure = new Error('browser tracing could not be added');
  vi.doMock('./sentry-page-load', () => ({
    ...actualPageLoad,
    tracePageLoad: () => {
      throw failure;
    },
  }));
  const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await import('./sentry-sdk');
  await vi.waitFor(() => expect(Sentry.captureException).toHaveBeenCalledWith(failure));
  expect(consoleWarn).not.toHaveBeenCalled();
  consoleWarn.mockRestore();
});

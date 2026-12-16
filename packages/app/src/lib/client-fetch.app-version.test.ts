import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const clientVersion = vi.hoisted(() => ({ version: '0.85.1' }));

vi.mock('@/lib/client-version', () => ({
  get BROWSER_RUNTIME_VERSION() {
    return clientVersion.version;
  },
  browserClientVersionHeaders: () => ({
    'openknowledge-client-protocol': '2',
    'openknowledge-client-runtime': clientVersion.version,
    'openknowledge-connection-type': 'browser',
  }),
}));

import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { installClientFetchWrapper } from './client-fetch';

type GlobalLike = { window?: Window; fetch?: typeof fetch };

const global = globalThis as unknown as GlobalLike;
const originalWindow = global.window;
const originalFetch = global.fetch;

function cloudWindow() {
  const fetchStub = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => {
    return Promise.resolve(new Response('{}', { status: 200 }));
  });
  global.window = {
    Event: globalThis.Event,
    fetch: fetchStub,
    dispatchEvent: vi.fn(() => true),
    location: {
      origin: 'http://localhost:5173',
      pathname: '/projects/abcdef01-2345-4234-8234-123456789012/',
    },
  } as unknown as Window;
  global.fetch = fetchStub as unknown as typeof fetch;
  return { fetchStub };
}

beforeEach(() => {
  clientVersion.version = '0.85.1';
});

afterEach(() => {
  resetAppUpdateRequiredForTests();
  if (originalWindow === undefined) delete global.window;
  else global.window = originalWindow;
  if (originalFetch === undefined) delete global.fetch;
  else global.fetch = originalFetch;
});

afterAll(() => {
  if (originalWindow === undefined) delete global.window;
  else global.window = originalWindow;
  if (originalFetch === undefined) delete global.fetch;
  else global.fetch = originalFetch;
});

describe('Cloud app-version request metadata', () => {
  test('stamps the known app version, and a minimum-version refusal requires the update', async () => {
    const { fetchStub } = cloudWindow();
    installClientFetchWrapper();
    expect(window.fetch).not.toBe(fetchStub);
    fetchStub.mockResolvedValueOnce(
      new Response('{}', { status: 409, headers: { 'openknowledge-min-app-version': '0.86.0' } }),
    );

    await window.fetch('/api/test-rescan-files', { method: 'POST' });

    const headers = new Headers(fetchStub.mock.calls[0]?.[1]?.headers);
    expect(headers.get('openknowledge-cloud-app-version')).toBe('0.85.1');
    expect(headers.get('openknowledge-client-runtime')).toBe('0.85.1');
    expect(isAppUpdateRequired()).toBe(true);
  });

  test('omits the canonical app version for an unknown build but keeps the runtime diagnostic', async () => {
    const { fetchStub } = cloudWindow();
    clientVersion.version = CLIENT_RUNTIME_VERSION_FALLBACK;
    installClientFetchWrapper();
    expect(window.fetch).not.toBe(fetchStub);
    fetchStub.mockResolvedValueOnce(
      new Response('{}', { status: 409, headers: { 'openknowledge-min-app-version': '0.86.0' } }),
    );

    await window.fetch('/api/test-rescan-files', { method: 'POST' });

    const headers = new Headers(fetchStub.mock.calls[0]?.[1]?.headers);
    expect(headers.get('openknowledge-cloud-app-version')).toBeNull();
    expect(headers.get('openknowledge-client-runtime')).toBe(CLIENT_RUNTIME_VERSION_FALLBACK);
    expect(isAppUpdateRequired()).toBe(true);
  });
});

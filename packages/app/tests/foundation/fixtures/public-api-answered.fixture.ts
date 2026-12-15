import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';

const fetchAtLoad = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
});

test('a public API operation the settings fake answers', async () => {
  installSettingsApi();
  const me = await fetch('/v1/me');
  expect(me.status).toBe(200);
});

test('a public API operation another fake answers beneath the settings fake', async () => {
  installNotificationsApi();
  installSettingsApi();
  const counts = await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  expect(await counts.json()).toEqual({ items: [], nextCursor: null, totalCount: 0 });
});

test("a public API operation the test's own fetch stub answers beneath the settings fake", async () => {
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(String(input), location.href).pathname === '/v1/me/notifications'
      ? Promise.resolve(Response.json({ items: [], cursor: '0' }))
      : beneath(input, init),
  );
  installSettingsApi();
  const arrivals = await fetch('/v1/me/notifications');
  expect(await arrivals.json()).toEqual({ items: [], cursor: '0' });
});

test('loopback requests that are not operations of the public API', async () => {
  installSettingsApi();
  const page = await fetch(location.href);
  const localApi = await fetch('/v1/local/doc-notices');
  const download = await fetch('/v1/brains/local/assets/download?path=a.png');
  expect([page.ok, localApi.status === 501, download.status === 501]).toEqual([true, false, false]);
});

test('the server reads every open brain makes, with no fake installed, are refused, not counted', async () => {
  const server = await fetch('/v1/brains/local/server');
  const status = await fetch('/v1/brains/local/server/status');
  expect([server.status, status.status]).toEqual([501, 501]);
});

test('a public API request made in its own onTestFinished, after its teardown removed its fakes, is refused, not counted', async () => {
  installSettingsApi();
  onTestFinished(async () => {
    expect(
      (await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true')).status,
    ).toBe(501);
  });
  expect((await fetch('/v1/me')).status).toBe(200);
});

describe('a group whose teardown puts back the fetch its file found when it loaded', () => {
  afterEach(async () => {
    globalThis.fetch = fetchAtLoad;
    expect(
      (await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true')).status,
    ).toBe(501);
  });

  test('a public API request its teardown makes after that is refused, not counted', () => {
    expect(globalThis.fetch).not.toBe(fetchAtLoad);
  });
});

test('a public API request whose signal was already aborted is left to the browser, which sends nothing', async () => {
  installSettingsApi();
  const outcome = await fetch('/brains/prj_handbook/v1/brains/local/comments', {
    signal: AbortSignal.abort(),
  }).then(
    () => 'answered',
    (error: unknown) => (error instanceof DOMException ? error.name : 'failed'),
  );
  expect(outcome).toBe('AbortError');
});

import { beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';

const leftWorkRelease = Promise.withResolvers<void>();
let leftWork: Promise<Response> | undefined;

beforeAll(async () => {
  await fetch('/v1/me/notifications');
});

test('requests an operation that the notifications fake, installed alone, hands on and no fake answers', async () => {
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  installNotificationsApi();
  const sessions = await fetch('/v1/me/sessions');
  expect(sessions.status).toBe(501);
});

test('requests a public API operation with no fake installed, after a test removed its stubs', async () => {
  const counts = await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  expect(counts.status).toBe(501);
});

test('requests a public API operation in its body after removing its fakes mid-test', async () => {
  installSettingsApi();
  vi.unstubAllGlobals();
  expect(
    (await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true')).status,
  ).toBe(501);
});

test('requests public API operations that no installed fake answers', async () => {
  installSettingsApi();
  const counts = await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  const comments = await fetch('/brains/prj_handbook/v1/brains/local/comments');
  expect([counts.status, comments.status]).toEqual([501, 501]);
});

test('makes a public API request in its own onTestFinished', async () => {
  installSettingsApi();
  onTestFinished(async () => {
    await fetch('/v1/me/notifications');
  });
  expect((await fetch('/v1/me')).status).toBe(200);
});

test('runs after that test and leaves work running that requests the public API once the test is over', async () => {
  installSettingsApi();
  leftWork = leftWorkRelease.promise.then(() =>
    fetch('/brains/prj_handbook/v1/brains/local/comments'),
  );
  expect((await fetch('/v1/me')).status).toBe(200);
});

describe('a later group that requests the public API in its beforeAll', () => {
  beforeAll(async () => {
    leftWorkRelease.resolve();
    await leftWork;
    await fetch('/v1/me/notifications?unread=true&limit=0&includeTotalCount=true');
  });

  test('runs after the requests made outside any test, and removes its stubs', () => {
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    expect(leftWork).toBeDefined();
  });
});

describe('a group that installs the settings fake in its beforeAll, after a test removed its stubs', () => {
  beforeAll(() => {
    installSettingsApi();
  });

  test('requests an operation that the fake installed in beforeAll does not answer', async () => {
    expect((await fetch('/v1/me/notifications')).status).toBe(501);
  });

  test('requests, in a later test of its group, an operation that the fake installed in beforeAll answers', async () => {
    expect((await fetch('/v1/me')).status).toBe(200);
  });
});

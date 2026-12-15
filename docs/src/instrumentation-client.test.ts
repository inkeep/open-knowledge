import { afterEach, expect, test, vi } from 'vitest';

const SHARE_PATH = '/d/AWh0dHBzOi8vZ2l0aHViLmNvbS9hY21lL2hhbmRib29rL2Jsb2IvbWFpbi9SRUFETUUubWQ';

async function analyticsInitOn(pathname: string) {
  vi.resetModules();
  vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', 'phc_test');
  vi.stubGlobal('window', { location: { pathname } });
  const init = vi.fn();
  vi.doMock('posthog-js/dist/posthog-recorder', () => ({}));
  vi.doMock('posthog-js/dist/module.no-external', () => ({ default: { init } }));
  await import('./instrumentation-client');
  return init;
}

afterEach(() => {
  vi.doUnmock('posthog-js/dist/posthog-recorder');
  vi.doUnmock('posthog-js/dist/module.no-external');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('analytics starts on a docs page', async () => {
  expect(await analyticsInitOn('/docs/changelog')).toHaveBeenCalledOnce();
});

test('analytics does not start on a legacy share page', async () => {
  expect(await analyticsInitOn(SHARE_PATH)).not.toHaveBeenCalled();
});

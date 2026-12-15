import type { CloudRelease, CloudReleaseRead } from '@inkeep/openknowledge-core/cloud-constants';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  type CloudReloadReason,
  UNREADABLE_ANSWER_RECHECK_MS,
  watchCloudRelease,
} from './cloud-release-watch';

const LOADED_BUILD = 'a'.repeat(40);
const NEWER_BUILD = 'b'.repeat(40);
const TAB_VERSION = '0.89.8-cloud.14879';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function release(overrides: Partial<CloudRelease> = {}): CloudRelease {
  return { buildSha: LOADED_BUILD, minAppVersion: '0.89.7-cloud.14310', appMajor: 0, ...overrides };
}

let stops: Array<() => void> = [];
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  warn.mockRestore();
  vi.useRealTimers();
});

function watch(opts: {
  served: CloudRelease | CloudReleaseRead;
  appVersion?: string;
  loadedBuild?: string | null;
}) {
  let served: CloudReleaseRead =
    'kind' in opts.served ? opts.served : { kind: 'release', release: opts.served };
  const reasons: CloudReloadReason[] = [];
  let check = () => {};
  let unreadable = () => {};
  let holdNext = false;
  let rejectNext: Error | null = null;
  let finishHeld: (read: CloudReleaseRead) => void = () => {};
  const readRelease = vi.fn((): Promise<CloudReleaseRead> => {
    if (rejectNext !== null) {
      const error = rejectNext;
      rejectNext = null;
      return Promise.reject(error);
    }
    if (holdNext) {
      holdNext = false;
      const held = Promise.withResolvers<CloudReleaseRead>();
      finishHeld = held.resolve;
      return held.promise;
    }
    return Promise.resolve(served);
  });
  const stop = watchCloudRelease({
    appVersion: opts.appVersion ?? TAB_VERSION,
    loadedBuild: opts.loadedBuild === undefined ? LOADED_BUILD : opts.loadedBuild,
    readRelease,
    onReloadNeeded: (reason) => reasons.push(reason),
    cadence: (run) => {
      check = run;
      return () => {
        check = () => {};
      };
    },
    unreadableAnswers: (listener) => {
      unreadable = listener;
      return () => {
        unreadable = () => {};
      };
    },
  });
  stops.push(stop);
  return {
    reasons,
    readRelease,
    serve: (next: CloudRelease | CloudReleaseRead) => {
      served = 'kind' in next ? next : { kind: 'release', release: next };
    },
    holdNextRead: () => {
      holdNext = true;
    },
    finishHeldRead: async (next: CloudRelease) => {
      finishHeld({ kind: 'release', release: next });
      await flush();
    },
    rejectNextRead: (error: Error) => {
      rejectNext = error;
    },
    check: async () => {
      check();
      await flush();
    },
    unreadableAnswer: async () => {
      unreadable();
      await flush();
    },
  };
}

test('a tab whose version is below the release floor needs a reload', async () => {
  const tab = watch({ served: release({ minAppVersion: '0.89.9-cloud.15000' }) });

  await tab.check();

  expect(tab.reasons).toEqual(['below-floor']);
});

test('a tab whose major version is behind the release needs a reload', async () => {
  const tab = watch({ served: release({ appMajor: 1 }) });

  await tab.check();

  expect(tab.reasons).toEqual(['major-behind']);
});

test('a deploy of another build that this tab can still work with does not prompt', async () => {
  const tab = watch({ served: release({ buildSha: NEWER_BUILD }) });

  await tab.check();
  await tab.check();

  expect(tab.reasons).toEqual([]);
  expect(tab.readRelease).toHaveBeenCalledTimes(2);
});

test('a tab without a known version never prompts on the version check', async () => {
  const tab = watch({
    served: release({ minAppVersion: '99.0.0', appMajor: 99 }),
    appVersion: '0.0.0-unknown',
  });

  await tab.check();

  expect(tab.reasons).toEqual([]);
});

test('an answer this build cannot read prompts when the server now runs another build', async () => {
  const tab = watch({ served: release({ buildSha: NEWER_BUILD }) });

  await tab.unreadableAnswer();

  expect(tab.reasons).toEqual(['unreadable-answer']);
});

test('an answer this build cannot read does not prompt while the server runs the same build', async () => {
  const tab = watch({ served: release() });

  await tab.unreadableAnswer();

  expect(tab.reasons).toEqual([]);
});

test('once a reload is needed the watch prompts once and stops checking', async () => {
  const tab = watch({ served: release({ minAppVersion: '0.89.9-cloud.15000' }) });

  await tab.check();
  await tab.check();
  await tab.unreadableAnswer();

  expect(tab.reasons).toEqual(['below-floor']);
  expect(tab.readRelease).toHaveBeenCalledTimes(1);
});

test('a release document it cannot read never prompts', async () => {
  const tab = watch({ served: { kind: 'unread', reason: 503 } });

  await tab.check();
  await tab.unreadableAnswer();

  expect(tab.reasons).toEqual([]);
});

test('an answer this build cannot read during a release read in flight prompts when that read finds another build', async () => {
  const tab = watch({ served: release() });
  tab.holdNextRead();

  await tab.check();
  await tab.unreadableAnswer();
  await tab.finishHeldRead(release({ buildSha: NEWER_BUILD }));

  expect(tab.reasons).toEqual(['unreadable-answer']);
  expect(tab.readRelease).toHaveBeenCalledTimes(1);
});

test('an answer this build cannot read is kept until a release read rules on the build', async () => {
  const tab = watch({ served: { kind: 'unread', reason: 503 } });

  await tab.unreadableAnswer();
  tab.serve(release({ buildSha: NEWER_BUILD }));
  await tab.check();

  expect(tab.reasons).toEqual(['unreadable-answer']);
  expect(tab.readRelease).toHaveBeenCalledTimes(2);
});

test('a release read that rejects does not stop the watch from reading again', async () => {
  const tab = watch({ served: release({ buildSha: NEWER_BUILD }) });
  const rejection = new Error('release read rejected');
  const vitestListeners = process.listeners('unhandledRejection');
  const surfaced: unknown[] = [];
  const capture = (reason: unknown) => surfaced.push(reason);
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', capture);
  try {
    tab.rejectNextRead(rejection);
    await tab.check();
    await flush();
  } finally {
    process.off('unhandledRejection', capture);
    for (const listener of vitestListeners) process.on('unhandledRejection', listener);
  }

  await tab.unreadableAnswer();

  expect(surfaced).toEqual([rejection]);
  expect(tab.readRelease).toHaveBeenCalledTimes(2);
  expect(tab.reasons).toEqual(['unreadable-answer']);
});

test('a burst of answers this build cannot read on the same build reads the release at most once per interval', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const tab = watch({ served: release() });

  for (let i = 0; i < 20; i++) await tab.unreadableAnswer();

  expect(tab.readRelease).toHaveBeenCalledTimes(1);

  vi.setSystemTime(Date.now() + UNREADABLE_ANSWER_RECHECK_MS);
  for (let i = 0; i < 20; i++) await tab.unreadableAnswer();

  expect(tab.readRelease).toHaveBeenCalledTimes(2);
  expect(tab.reasons).toEqual([]);
});

test('an answer this build cannot read between rate-limited reads prompts on the next read that finds another build', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const tab = watch({ served: release() });

  await tab.unreadableAnswer();
  await tab.unreadableAnswer();
  tab.serve(release({ buildSha: NEWER_BUILD }));
  await tab.check();

  expect(tab.readRelease).toHaveBeenCalledTimes(2);
  expect(tab.reasons).toEqual(['unreadable-answer']);
});

function watchOffEvents(): unknown[] {
  return warn.mock.calls
    .map(([line]) => (typeof line === 'string' ? JSON.parse(line) : null))
    .filter((event) => event?.event === 'ok-cloud-release-watch-off');
}

test('a tab with a known version and a page build stamp reports no trigger off', () => {
  watch({ served: release() });

  expect(warn.mock.calls).toEqual([]);
});

test('a tab without a known version reports its version trigger off', () => {
  watch({ served: release(), appVersion: '0.0.0-unknown' });

  expect(watchOffEvents()).toEqual([
    { event: 'ok-cloud-release-watch-off', triggers: ['version'], appVersion: '0.0.0-unknown' },
  ]);
});

test('a page without a build stamp reports its unreadable-answer trigger off', async () => {
  const tab = watch({ served: release({ buildSha: NEWER_BUILD }), loadedBuild: null });

  await tab.unreadableAnswer();

  expect(watchOffEvents()).toEqual([
    {
      event: 'ok-cloud-release-watch-off',
      triggers: ['unreadable-answer'],
      appVersion: TAB_VERSION,
    },
  ]);
  expect(tab.reasons).toEqual([]);
});

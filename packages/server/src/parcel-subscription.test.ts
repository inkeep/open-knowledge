import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AsyncSubscription, Event } from '@parcel/watcher';
import { beforeEach, describe, expect, test } from 'vitest';
import { loadNativeWatcher } from './optional-services.node.ts';
import { subscribeParcel } from './parcel-subscription.ts';
import {
  failNextNativeRelease,
  forgetNativeSubscriptions,
  type NativeSubscriptionDouble,
  nativeSubscriptionOn,
  parcelWatcherModule,
} from './parcel-watcher-double.test-helper.ts';

const POSIX_PLATFORMS = ['linux', 'darwin'] as const satisfies readonly NodeJS.Platform[];
const PLATFORMS = ['win32', ...POSIX_PLATFORMS] as const satisfies readonly NodeJS.Platform[];
const NATIVE_RELEASES_PER_RELEASE = [
  ['win32', 0],
  ['linux', 1],
  ['darwin', 1],
] as const satisfies readonly (readonly [NodeJS.Platform, number])[];
const WATCHED_DIR = join(tmpdir(), 'ok-parcel-subscription');

beforeEach(() => {
  forgetNativeSubscriptions();
});

interface Subscribed {
  readonly subscription: AsyncSubscription;
  readonly native: NativeSubscriptionDouble;
  readonly delivered: Event[][];
}

async function subscribeOn(platform?: NodeJS.Platform): Promise<Subscribed> {
  const delivered: Event[][] = [];
  const subscription = await subscribeParcel(
    parcelWatcherModule,
    WATCHED_DIR,
    (_err, events) => {
      delivered.push(events);
    },
    undefined,
    platform,
  );
  return { subscription, native: nativeSubscriptionOn(WATCHED_DIR), delivered };
}

function created(name: string): Event {
  return { type: 'create', path: join(WATCHED_DIR, name) };
}

async function deliverLive(subscribed: Subscribed): Promise<void> {
  await subscribed.native.deliver([created('before.md')]);
  expect(subscribed.delivered, 'live delivery').toEqual([[created('before.md')]]);
}

describe('releasing a subscription taken through subscribeParcel', () => {
  test.each(NATIVE_RELEASES_PER_RELEASE)(
    'on %s, a release asks the addon to unsubscribe natively %i time(s)',
    async (platform, nativeReleases) => {
      const { subscription, native } = await subscribeOn(platform);

      await subscription.unsubscribe();

      expect(native.nativeReleases(), 'native unsubscribe calls').toBe(nativeReleases);
    },
  );

  test.each(PLATFORMS)(
    'on %s, a batch the addon delivers after the release reaches no consumer',
    async (platform) => {
      const subscribed = await subscribeOn(platform);
      await deliverLive(subscribed);

      await subscribed.subscription.unsubscribe();
      await subscribed.native.deliver([created('after.md')]);

      expect(subscribed.delivered).toEqual([[created('before.md')]]);
    },
  );

  test.each(POSIX_PLATFORMS)(
    'on %s, a batch the addon delivers while the native unsubscribe is in flight reaches no consumer',
    async (platform) => {
      const subscribed = await subscribeOn(platform);
      await deliverLive(subscribed);

      subscribed.native.deliverWhileReleasing([created('during.md')]);
      await subscribed.subscription.unsubscribe();

      expect(subscribed.native.nativeReleases(), 'native unsubscribe calls').toBe(1);
      expect(subscribed.delivered).toEqual([[created('before.md')]]);
    },
  );

  test.each(POSIX_PLATFORMS)(
    'on %s, a second release asks the addon for nothing more',
    async (platform) => {
      const { subscription, native } = await subscribeOn(platform);

      await subscription.unsubscribe();
      await subscription.unsubscribe();

      expect(native.nativeReleases(), 'native unsubscribe calls').toBe(1);
    },
  );

  test('a release settles when inotify reports the directory watch the kernel already dropped', async () => {
    const { subscription, native } = await subscribeOn('linux');
    failNextNativeRelease(WATCHED_DIR, 'Unable to remove watcher: Invalid argument');

    await expect(subscription.unsubscribe()).resolves.toBeUndefined();
    expect(native.nativeReleases(), 'native unsubscribe calls').toBe(1);
  });

  test.each(POSIX_PLATFORMS)(
    'on %s, any other native release failure rejects',
    async (platform) => {
      const { subscription } = await subscribeOn(platform);
      failNextNativeRelease(WATCHED_DIR, 'Unable to remove watcher: Bad file descriptor');

      await expect(subscription.unsubscribe()).rejects.toThrow(
        'Unable to remove watcher: Bad file descriptor',
      );
    },
  );

  test('without a platform, the host platform decides whether a release unsubscribes natively', async () => {
    const { subscription, native } = await subscribeOn();

    await subscription.unsubscribe();

    expect(native.nativeReleases(), 'native unsubscribe calls').toBe(
      process.platform === 'win32' ? 0 : 1,
    );
  });
});

describe('releasing a native subscription', () => {
  test.runIf(process.platform === 'linux')(
    'settles after a renamed folder holding a subfolder was deleted',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'ok-parcel-release-'));
      try {
        await mkdir(join(root, 'before', 'child'), { recursive: true });
        const seen: Event[] = [];
        const subscription = await subscribeParcel(
          await loadNativeWatcher(),
          root,
          (_err, events) => {
            seen.push(...events);
          },
        );
        const delivered = (type: Event['type'], name: string) =>
          expect
            .poll(
              () => seen.some((event) => event.type === type && event.path === join(root, name)),
              {
                timeout: 5_000,
              },
            )
            .toBe(true);
        await rename(join(root, 'before'), join(root, 'after'));
        await delivered('create', 'after');
        await rm(join(root, 'after'), { recursive: true });
        await delivered('delete', 'after');

        await expect(subscription.unsubscribe()).resolves.toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

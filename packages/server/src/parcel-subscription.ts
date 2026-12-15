import type { AsyncSubscription, Options, SubscribeCallback } from '@parcel/watcher';
import { getLogger } from './logger.ts';

export type NativeWatcherBackend = Pick<typeof import('@parcel/watcher'), 'subscribe'>;

const INOTIFY_WATCH_ALREADY_DROPPED = 'Unable to remove watcher: Invalid argument';

const log = getLogger('parcel-subscription');

export async function subscribeParcel(
  parcel: NativeWatcherBackend,
  dir: string,
  onEvents: SubscribeCallback,
  options?: Options,
  platform: NodeJS.Platform = process.platform,
): Promise<AsyncSubscription> {
  let deliver: SubscribeCallback | null = onEvents;
  const subscription = await parcel.subscribe(
    dir,
    (err, events) => deliver?.(err, events),
    options,
  );
  return {
    async unsubscribe() {
      if (deliver === null) return;
      deliver = null;
      // UPSTREAM(parcel-bundler/watcher#262): the win32 native unsubscribe frees the subscription while its read's completion is still queued
      if (platform === 'win32') return;
      try {
        await subscription.unsubscribe();
      } catch (error) {
        // UPSTREAM(parcel-bundler/watcher#129): after a renamed folder is deleted the inotify unsubscribe throws EINVAL at the first subfolder watch the kernel already removed and can leave later watches unreleased
        if (!(error instanceof Error) || error.message !== INOTIFY_WATCH_ALREADY_DROPPED)
          throw error;
        log.warn(
          { dir, err: error },
          'native watcher release stopped at a watch the kernel removed',
        );
      }
    },
  };
}

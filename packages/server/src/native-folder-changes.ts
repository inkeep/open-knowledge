import { loadNativeWatcher } from '#optional-services';
import { getLogger } from './logger.ts';
import { incrementWatcherErrors } from './metrics.ts';
import { classifyParcelNotification } from './parcel-recovery.ts';
import { subscribeParcel } from './parcel-subscription.ts';
import { watcherClock } from './watcher-clock.ts';
import { createResubscriber } from './watcher-freshness.ts';

const log = getLogger('native-folder-changes');

export interface NativeFolderEvent {
  readonly path: string;
  readonly type: 'create' | 'update' | 'delete';
}

export interface NativeFolderSubscription {
  close(): Promise<void>;
}

export interface NativeFolderSubscribeOptions {
  readonly ignore?: readonly string[];
  readonly onResubscribed?: () => void;
  readonly coverageWhileLost?: string;
}

export async function subscribeNativeFolderChanges(
  folder: string,
  onChange: (
    absPaths: readonly string[],
    rescanRequired: boolean,
    events: readonly NativeFolderEvent[],
  ) => void,
  onError: (err: unknown) => void,
  options: NativeFolderSubscribeOptions = {},
): Promise<NativeFolderSubscription | null> {
  let parcel: Awaited<ReturnType<typeof loadNativeWatcher>>;
  try {
    parcel = await loadNativeWatcher();
  } catch {
    return null;
  }
  const ignore = [...(options.ignore ?? [])];
  const resubscriber = createResubscriber({
    clock: watcherClock(),
    root: folder,
    backendName: 'parcel',
    coverageWhileLost: options.coverageWhileLost ?? 'changes made outside the app are not reported',
    subscribe: (generation) =>
      subscribeParcel(
        parcel,
        folder,
        (err, events) => {
          if (!resubscriber.isLive(generation)) return;
          const notification = classifyParcelNotification(err, events);
          if (notification.kind === 'error') {
            incrementWatcherErrors();
            resubscriber.lost('error', generation, notification.error);
            onError(notification.error);
            return;
          }
          if (notification.kind === 'rescan') {
            log.warn(
              { err: notification.error, eventCount: notification.events.length },
              'native folder recovery requested',
            );
          }
          onChange(
            notification.events.map((event) => event.path),
            notification.kind === 'rescan',
            notification.events,
          );
        },
        { ignore },
      ),
    onResubscribed: () => options.onResubscribed?.(),
  });
  try {
    await resubscriber.start();
  } catch {
    return null;
  }
  return { close: () => resubscriber.close() };
}

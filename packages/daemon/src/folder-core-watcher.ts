import { type WatchEventType, watch } from 'node:fs';
import {
  createResubscriber,
  type NativeFolderSubscription,
  watcherClock,
} from '@inkeep/openknowledge-server';

interface CoreFolderWatcherOptions {
  readonly folder: string;
  readonly onEvent: (eventType: WatchEventType, filename: string | null) => void;
  readonly onError: (error: unknown) => void;
  readonly onRescan: () => void;
}

export async function subscribeCoreFolderChanges(
  options: CoreFolderWatcherOptions,
): Promise<NativeFolderSubscription> {
  const resubscriber = createResubscriber({
    clock: watcherClock(),
    root: options.folder,
    backendName: 'windows-node',
    coverageWhileLost: 'folder changes require a rescan before synchronization resumes',
    subscribe: async (generation) => {
      let closed = false;
      let terminal = false;
      const ended = Promise.withResolvers<void>();
      const watcher = watch(
        options.folder,
        { recursive: true, encoding: 'utf8' },
        (eventType, filename) => {
          if (!closed && resubscriber.isLive(generation)) options.onEvent(eventType, filename);
        },
      );
      watcher.once('close', () => {
        terminal = true;
        ended.resolve();
      });
      watcher.on('error', (error) => {
        terminal = true;
        ended.resolve();
        if (closed || !resubscriber.isLive(generation)) return;
        resubscriber.lost('error', generation, error);
        options.onError(error);
      });
      return {
        async unsubscribe() {
          if (closed) return;
          closed = true;
          if (!terminal) watcher.close();
          await ended.promise;
        },
      };
    },
    onResubscribed: options.onRescan,
  });
  await resubscriber.start();
  let closePromise: Promise<void> | null = null;
  return { close: () => (closePromise ??= resubscriber.close()) };
}

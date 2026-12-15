import { join } from 'node:path';
import type { NotificationApi, NotificationOptionsLike } from './desktop-notifications.ts';

export const MENU_CATALOG_DIR = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'app',
  'src',
  'locales',
);

type NotificationCall =
  | { readonly op: 'create'; readonly index: number; readonly options: NotificationOptionsLike }
  | { readonly op: 'show'; readonly index: number }
  | { readonly op: 'close'; readonly index: number }
  | { readonly op: 'removeGroup'; readonly groupId: string };

export function recordingNotificationApi(options: { supported?: boolean } = {}) {
  const calls: NotificationCall[] = [];
  const listeners: Array<Map<string, Array<(...args: unknown[]) => void>>> = [];
  const emit = (index: number, event: string, ...args: unknown[]): void => {
    for (const listener of listeners[index]?.get(event) ?? []) listener(...args);
  };
  const api: NotificationApi = {
    isSupported: () => options.supported ?? true,
    removeGroup: (groupId) => {
      calls.push({ op: 'removeGroup', groupId });
    },
    create: (notificationOptions) => {
      const index = listeners.length;
      const own = new Map<string, Array<(...args: unknown[]) => void>>();
      listeners.push(own);
      calls.push({ op: 'create', index, options: notificationOptions });
      return {
        show: () => {
          calls.push({ op: 'show', index });
        },
        close: () => {
          calls.push({ op: 'close', index });
        },
        on: (event: string, listener: (...args: never[]) => void) => {
          own.set(event, [...(own.get(event) ?? []), listener as (...args: unknown[]) => void]);
        },
      };
    },
  };
  return {
    api,
    calls,
    click: (index: number) => emit(index, 'click'),
    dismiss: (index: number) => emit(index, 'close'),
    fail: (index: number, error: string) => emit(index, 'failed', {}, error),
  };
}

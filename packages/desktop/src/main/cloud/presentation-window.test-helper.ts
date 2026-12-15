import { EventEmitter } from 'node:events';
import type { SlidePreviewCopy } from '@inkeep/openknowledge-core/slides-preview';
import type { BrowserWindow } from 'electron';
import { vi } from 'vitest';

export const presentationCopy: SlidePreviewCopy = {
  title: 'Localized presentation',
  unavailable: 'Unavailable',
  frontmatter: 'Frontmatter',
  syntax: 'Syntax',
  asset: 'Asset',
  limit: 'Limit',
  capacity: 'Close another preview',
  runtime: 'Runtime',
  access: 'Access refused',
  toolchain: 'Slide previews are not installed',
  outdated: 'The brain server is too old to preview slides',
  outdatedRestart: 'Restart the brain server from the editor, then try again',
  retry: 'Try again',
  offline: 'Offline',
  location: 'Line {line}, column {column}',
  locale: 'en',
  direction: 'ltr',
  colorScheme: 'light',
};
export function presentationWindow(url: string) {
  const events = new EventEmitter();
  let currentUrl = url;
  const contents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn<(handler: () => { action: 'deny' }) => void>(),
    executeJavaScript: vi.fn(async () => true),
    getURL: () => currentUrl,
    session: {
      setPermissionRequestHandler: vi.fn<(handler: unknown) => void>(),
      setPermissionCheckHandler: vi.fn<(handler: unknown) => void>(),
    },
  });
  let destroyed = false;
  const window = Object.assign(events, {
    id: 1,
    webContents: contents,
    loadURL: vi.fn(async (url: string) => {
      currentUrl = url;
    }),
    show: vi.fn<() => void>(),
    setTitle: vi.fn<(title: string) => void>(),
    isDestroyed: () => destroyed,
    close: () => {
      destroyed = true;
      events.emit('closed');
    },
  });
  const createWindow = vi.fn<(partition: string, title: string) => BrowserWindow>(
    () => window as unknown as BrowserWindow,
  );
  return { events, contents, window, createWindow };
}

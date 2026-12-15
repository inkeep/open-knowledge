import { act, cleanup } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { beginServerExchange, noteServerAnswered } from '@/lib/server-reachability';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

export const PATH = 'images/diagram.png';
export const OTHER_PATH = 'images/photo.png';
export const OFFLINE_NOTICE = 'Not available offline. This will load when you reconnect.';
export const CHUNK_FAILURE = "Couldn't load part of the app";
export const CHUNK_FAILURE_CAUSES =
  'The connection may have dropped, or a newer version of OpenKnowledge may have been deployed since this tab opened.';
export const OFFLINE_FAILURE = 'You appear to be offline. Check your connection and try again.';

export function readsOnline(value: boolean): void {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
}

export function goOffline(): void {
  readsOnline(false);
  act(() => {
    window.dispatchEvent(new Event('offline'));
  });
}

export function comeOnline(): void {
  readsOnline(true);
  act(() => {
    window.dispatchEvent(new Event('online'));
  });
}

export function serverAnswers(): void {
  act(() => noteServerAnswered(beginServerExchange()));
}

export function silenceExpectedErrors(): void {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}

export function keepNetworkUnreachable(): void {
  vi.spyOn(window, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
}

let filePanelInstance = 0;

export async function importFreshFilePanel() {
  filePanelInstance += 1;
  const fresh: typeof import('./FilePanel') = await import(
    /* @vite-ignore */ `./FilePanel.tsx?instance=${filePanelInstance}`
  );
  return fresh.FilePanel;
}

export async function renderAppWithFreshFilePanel(
  restOfApp: ReactElement,
  { isCollapsed = false } = {},
) {
  const FilePanel = await importFreshFilePanel();
  const app = (collapsed: boolean, path: string) => (
    <AppErrorBoundary>
      {restOfApp}
      <FilePanel key={path} path={path} isCollapsed={collapsed} />
    </AppErrorBoundary>
  );
  const view = renderWithI18n(app(isCollapsed, PATH));
  return {
    expand: () => view.rerender(app(false, PATH)),
    open: (path: string) => view.rerender(app(false, path)),
  };
}

export async function releaseFilePanelCase(): Promise<void> {
  cleanup();
  readsOnline(true);
  window.dispatchEvent(new Event('online'));
  await vi.dynamicImportSettled();
  vi.restoreAllMocks();
}

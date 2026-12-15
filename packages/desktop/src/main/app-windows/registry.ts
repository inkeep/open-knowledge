import { isAppShellAddress } from '@inkeep/openknowledge-core';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type * as z from 'zod';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import type { EventChannels } from '../../shared/ipc-events.ts';

export type AppWindowId = number & z.$brand<'app-window'>;

export interface AppWindowHandle {
  readonly id: number;
  readonly webContents: {
    readonly id: number;
    getURL(): string;
    isDestroyed(): boolean;
    send(channel: string, ...args: unknown[]): void;
  };
  isDestroyed(): boolean;
}

export interface AppWindow<W extends AppWindowHandle> {
  readonly id: AppWindowId;
  readonly kind: OkDesktopWindowKind;
  readonly window: W;
  readonly webContentsId: number;
}

interface FrameIdentity {
  readonly frameTreeNodeId: number;
}

export interface AppWindowSender {
  readonly sender: { readonly id: number; readonly mainFrame: FrameIdentity | null };
  readonly senderFrame: (FrameIdentity & { readonly url: string }) | null;
}

export type HandedTarget = 'start' | 'event' | 'gone';

export interface AppWindowRegistry<W extends AppWindowHandle> {
  windows(): readonly AppWindow<W>[];
  window(id: AppWindowId): AppWindow<W> | undefined;
  byWebContents(webContentsId: number): AppWindow<W> | undefined;
  windowOf(event: AppWindowSender): AppWindow<W> | undefined;
  send<K extends keyof EventChannels>(
    id: AppWindowId,
    channel: K,
    payload: EventChannels[K]['payload'],
  ): boolean;
  takeStartTarget(id: AppWindowId): WindowTarget | null;
  queuedStartTarget(id: AppWindowId): WindowTarget | null;
  handTarget(id: AppWindowId, target: WindowTarget, delivery: number): HandedTarget;
  onFocused(listener: (appWindow: AppWindow<W>) => void): () => void;
  onClosed(listener: (appWindow: AppWindow<W>) => void): () => void;
}

export interface AppWindowRegistryWriter<W extends AppWindowHandle> {
  readonly registry: AppWindowRegistry<W>;
  add(window: W, kind: OkDesktopWindowKind, startTarget: WindowTarget | null): AppWindow<W>;
  focused(id: AppWindowId): void;
  closed(id: AppWindowId): void;
}

function appWindowIdOf(window: AppWindowHandle): AppWindowId {
  return window.id as AppWindowId;
}

function isMainFrame(event: AppWindowSender): boolean {
  const frame = event.senderFrame;
  const main = event.sender.mainFrame;
  return frame !== null && main !== null && frame.frameTreeNodeId === main.frameTreeNodeId;
}

function showsTheApp(window: AppWindowHandle): boolean {
  return (
    !window.isDestroyed() &&
    !window.webContents.isDestroyed() &&
    isAppShellAddress(window.webContents.getURL())
  );
}

export function createAppWindowRegistry<W extends AppWindowHandle>(): AppWindowRegistryWriter<W> {
  const windows = new Map<AppWindowId, AppWindow<W>>();
  const startTargets = new Map<AppWindowId, WindowTarget | null>();
  const focusedListeners = new Set<(appWindow: AppWindow<W>) => void>();
  const closedListeners = new Set<(appWindow: AppWindow<W>) => void>();

  function listen(
    listeners: Set<(appWindow: AppWindow<W>) => void>,
    listener: (appWindow: AppWindow<W>) => void,
  ): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function send<K extends keyof EventChannels>(
    id: AppWindowId,
    channel: K,
    payload: EventChannels[K]['payload'],
  ): boolean {
    const appWindow = windows.get(id);
    if (appWindow === undefined || !showsTheApp(appWindow.window)) return false;
    appWindow.window.webContents.send(channel, payload);
    return true;
  }

  function byWebContents(webContentsId: number): AppWindow<W> | undefined {
    for (const appWindow of windows.values()) {
      if (appWindow.webContentsId === webContentsId) return appWindow;
    }
    return undefined;
  }

  const registry: AppWindowRegistry<W> = {
    windows: () => [...windows.values()],
    window: (id) => windows.get(id),
    byWebContents,
    windowOf: (event) => {
      if (!isMainFrame(event) || !isAppShellAddress(event.senderFrame?.url ?? '')) return undefined;
      return byWebContents(event.sender.id);
    },
    send,
    takeStartTarget: (id) => {
      const target = startTargets.get(id) ?? null;
      startTargets.delete(id);
      return target;
    },
    queuedStartTarget: (id) => startTargets.get(id) ?? null,
    handTarget: (id, target, delivery) => {
      const appWindow = windows.get(id);
      if (appWindow === undefined || appWindow.window.isDestroyed()) return 'gone';
      if (startTargets.has(id)) {
        startTargets.set(id, target);
        return 'start';
      }
      return send(id, 'ok:landing:target', { target, delivery }) ? 'event' : 'gone';
    },
    onFocused: (listener) => listen(focusedListeners, listener),
    onClosed: (listener) => listen(closedListeners, listener),
  };

  return {
    registry,
    add: (window, kind, startTarget) => {
      const appWindow: AppWindow<W> = {
        id: appWindowIdOf(window),
        kind,
        window,
        webContentsId: window.webContents.id,
      };
      windows.set(appWindow.id, appWindow);
      startTargets.set(appWindow.id, startTarget);
      return appWindow;
    },
    focused: (id) => {
      const appWindow = windows.get(id);
      if (appWindow === undefined) return;
      for (const listener of focusedListeners) listener(appWindow);
    },
    closed: (id) => {
      const appWindow = windows.get(id);
      if (appWindow === undefined) return;
      windows.delete(id);
      startTargets.delete(id);
      for (const listener of closedListeners) listener(appWindow);
    },
  };
}

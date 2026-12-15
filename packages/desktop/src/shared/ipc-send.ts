import type { EventChannels } from './ipc-events.ts';
import { MENU_ACTION_BUFFER_POLICY } from './menu-action-buffer.ts';

export interface SendableWebContents {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed?(): boolean;
}

export function sendToRenderer<K extends keyof EventChannels>(
  webContents: SendableWebContents,
  channel: K,
  payload: EventChannels[K]['payload'],
): void {
  webContents.send(channel, payload);
}

export interface GateableWebContents extends SendableWebContents {
  once(event: 'dom-ready' | 'did-finish-load', listener: () => void): void;
}

export function registerPendingDelivery<K extends keyof EventChannels>(
  webContents: GateableWebContents,
  channel: K,
  payload: EventChannels[K]['payload'],
  opts?: { readonly event?: 'dom-ready' | 'did-finish-load' },
): void {
  webContents.once(opts?.event ?? 'dom-ready', () => {
    if (webContents.isDestroyed?.() === true) return;
    sendToRenderer(webContents, channel, payload);
  });
}

export function deliverAfterMainFrameLoad<K extends keyof EventChannels>(
  webContents: GateableWebContents & { isLoadingMainFrame?(): boolean },
  channel: K,
  payload: EventChannels[K]['payload'],
): void {
  if (webContents.isDestroyed?.() === true) return;
  if (webContents.isLoadingMainFrame?.() === true) {
    registerPendingDelivery(webContents, channel, payload, { event: 'did-finish-load' });
  } else {
    sendToRenderer(webContents, channel, payload);
  }
}

export function deliverMenuAction(
  webContents: GateableWebContents & { isLoadingMainFrame?(): boolean },
  dispatch: EventChannels['ok:menu-action']['payload'],
): void {
  if (MENU_ACTION_BUFFER_POLICY[dispatch.action] === 'never-buffer')
    sendToRenderer(webContents, 'ok:menu-action', dispatch);
  else deliverAfterMainFrameLoad(webContents, 'ok:menu-action', dispatch);
}

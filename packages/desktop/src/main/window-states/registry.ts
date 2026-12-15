import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { IpcMainInvokeEvent } from 'electron';
import type { EventChannels } from '../../shared/ipc-events.ts';
import type { ShellWindowId } from './window-states.ts';

export interface RegisteredWindow {
  readonly id: ShellWindowId;
  readonly kind: OkDesktopWindowKind;
}

export interface ShellWindowRegistry {
  windowOf(event: IpcMainInvokeEvent): RegisteredWindow | undefined;
  windows(): readonly RegisteredWindow[];
  send<K extends keyof EventChannels>(
    id: ShellWindowId,
    channel: K,
    payload: EventChannels[K]['payload'],
  ): boolean;
  onFocused(listener: (window: RegisteredWindow) => void): () => void;
  onClosed(listener: (window: RegisteredWindow) => void): () => void;
}

class NotAShellWindowError extends Error {
  constructor(channel: string) {
    super(`${channel} answers only a registered window's own page.`);
    this.name = 'NotAShellWindowError';
  }
}

export function senderWindow(
  registry: Pick<ShellWindowRegistry, 'windowOf'>,
  event: IpcMainInvokeEvent,
  channel: string,
): RegisteredWindow {
  const window = registry.windowOf(event);
  if (window === undefined) throw new NotAShellWindowError(channel);
  return window;
}

export type LiveMark = number | null;

export type SystemChannelState = 'unbound' | 'down' | 'live';

export interface SystemChannelBinding {
  live(): void;
  lost(): void;
  release(): void;
}

interface Binding {
  readonly connected: () => boolean;
  lost: boolean;
}

function channelUp(binding: Binding): boolean {
  return !binding.lost && binding.connected();
}

let bound: Binding | null = null;
let epoch = 0;
let liveSinceAt = Number.POSITIVE_INFINITY;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeSystemChannel(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function bindSystemChannel(connected: () => boolean): SystemChannelBinding {
  const binding: Binding = { connected, lost: false };
  bound = binding;
  epoch += 1;
  liveSinceAt = Number.POSITIVE_INFINITY;
  notify();
  return {
    live() {
      if (bound !== binding) return;
      binding.lost = false;
      epoch += 1;
      liveSinceAt = Date.now();
      notify();
    },
    lost() {
      if (bound !== binding) return;
      binding.lost = true;
      notify();
    },
    release() {
      if (bound !== binding) return;
      bound = null;
      epoch += 1;
      liveSinceAt = Number.POSITIVE_INFINITY;
      notify();
    },
  };
}

export function systemChannelState(): SystemChannelState {
  if (bound === null) return 'unbound';
  return channelUp(bound) ? 'live' : 'down';
}

export function captureLiveMark(): LiveMark {
  return bound !== null && channelUp(bound) ? epoch : null;
}

export function liveSince(): number {
  return liveSinceAt;
}

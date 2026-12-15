import { vi } from 'vitest';

export function isolateBroadcastChannels(): void {
  const scope = crypto.randomUUID();
  const NativeChannel = globalThis.BroadcastChannel;
  vi.stubGlobal(
    'BroadcastChannel',
    class extends NativeChannel {
      constructor(name: string) {
        super(`${scope}-${name}`);
      }
    },
  );
}

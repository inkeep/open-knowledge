import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventChannels } from '../shared/ipc-events.ts';

type IpcListener = (event: unknown, ...args: unknown[]) => void;

const exposed = new Map<string, Record<string, unknown>>();
const channelListeners = new Map<string, Set<IpcListener>>();

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: Record<string, unknown>) => {
      exposed.set(key, value);
    },
  },
  ipcRenderer: {
    invoke: () => Promise.resolve({ ok: true }),
    on: (channel: string, listener: IpcListener) => {
      const set = channelListeners.get(channel) ?? new Set<IpcListener>();
      set.add(listener);
      channelListeners.set(channel, set);
    },
    removeListener: (channel: string, listener: IpcListener) => {
      channelListeners.get(channel)?.delete(listener);
    },
    send: () => {},
  },
  webUtils: { getPathForFile: () => '' },
}));

const DIALOG_REQUEST_CHANNEL =
  'ok:update:v1-upgrade-dialog-requested' satisfies keyof EventChannels;

type DialogRequestBridge = {
  onV1UpgradeDialogRequested(cb: () => void): () => void;
};

async function loadBridge(): Promise<DialogRequestBridge> {
  exposed.clear();
  channelListeners.clear();
  vi.resetModules();
  await import('./index.ts');
  const bridge = exposed.get('okDesktop');
  if (bridge === undefined) throw new Error('preload did not expose okDesktop');
  return bridge as unknown as DialogRequestBridge;
}

function sendDialogRequestFromMain(): void {
  for (const listener of channelListeners.get(DIALOG_REQUEST_CHANNEL) ?? []) listener({});
}

beforeEach(() => {
  exposed.clear();
  channelListeners.clear();
});

describe('preload delivery of the main process request to open the 1.0 dialog', () => {
  it('delivers each request to the window that subscribed', async () => {
    const bridge = await loadBridge();
    const onRequest = vi.fn();
    bridge.onV1UpgradeDialogRequested(onRequest);

    sendDialogRequestFromMain();
    sendDialogRequestFromMain();

    expect(onRequest).toHaveBeenCalledTimes(2);
  });

  it('stops delivering once the window unsubscribes', async () => {
    const bridge = await loadBridge();
    const onRequest = vi.fn();
    const unsubscribe = bridge.onV1UpgradeDialogRequested(onRequest);
    sendDialogRequestFromMain();
    expect(onRequest).toHaveBeenCalledTimes(1);

    unsubscribe();
    sendDialogRequestFromMain();

    expect(onRequest).toHaveBeenCalledTimes(1);
  });
});

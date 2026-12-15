import { act } from '@testing-library/react';
import { onTestFinished, vi } from 'vitest';

type CloseWatcherHandle = EventTarget & { requestClose(): void; destroy(): void };
type CloseWatcherConstructor = new () => CloseWatcherHandle;

export function recordCloseWatchers() {
  const { CloseWatcher } = globalThis as { CloseWatcher?: CloseWatcherConstructor };
  if (!CloseWatcher) throw new Error('This Chromium has no CloseWatcher');
  const live = new Set<CloseWatcherHandle>();
  class RecordingCloseWatcher extends CloseWatcher {
    constructor() {
      super();
      live.add(this);
      this.addEventListener('close', () => live.delete(this));
    }
    override destroy() {
      live.delete(this);
      super.destroy();
    }
  }
  vi.stubGlobal('CloseWatcher', RecordingCloseWatcher);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return {
    sendBackGesture: async () => {
      act(() => [...live].at(-1)?.requestClose());
      await new Promise((settled) => setTimeout(settled));
    },
    liveWatchers: () => live.size,
  };
}

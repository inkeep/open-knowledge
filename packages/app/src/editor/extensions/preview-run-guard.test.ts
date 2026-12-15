import { describe, expect, it } from 'vitest';
import {
  createPreviewRunGuard,
  type LiveRunRecord,
  PREVIEW_RUN_HIDDEN_STALE_MS,
  PREVIEW_RUN_STALE_MS,
  PREVIEW_RUN_STOPPED_CAP,
  PREVIEW_RUN_STOPPED_TTL_MS,
  type PreviewRunStore,
  previewRunFingerprint,
  type StoppedRuns,
} from './preview-run-guard';

function memoryStore(): PreviewRunStore & { refuseStoppedWrites: boolean } {
  let stopped: StoppedRuns = {};
  const live = new Map<string, LiveRunRecord>();
  return {
    refuseStoppedWrites: false,
    readStopped: () => ({ ...stopped }),
    writeStopped(next) {
      if (this.refuseStoppedWrites) return false;
      stopped = { ...next };
      return true;
    },
    readLive: () => [...live].map(([windowId, record]) => ({ windowId, record })),
    writeLive: (windowId, record) => live.set(windowId, record),
    removeLive: (windowId) => live.delete(windowId),
  };
}

function harness() {
  const store = memoryStore();
  let clock = 1_000_000;
  const now = () => clock;
  const openWindow = (windowId: string, visible = true) =>
    createPreviewRunGuard({ store, windowId, now, visible });
  return {
    store,
    openWindow,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const looping = previewRunFingerprint('<script>for (;;) {}</script>');
const healthy = previewRunFingerprint('<p>hello</p>');
const running = () => true;

describe('preview run guard', () => {
  it('holds content that was running in a window that stopped beating while shown', () => {
    const { openWindow, advance } = harness();
    const frozen = openWindow('frozen');
    frozen.begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS + 1);

    const next = openWindow('next');
    expect(next.stoppedBefore(looping)).toBe(true);
    expect(next.stoppedBefore(healthy)).toBe(false);
  });

  it('keeps holding that content in later windows until the reader runs it', () => {
    const { openWindow, advance } = harness();
    openWindow('frozen').begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS + 1);
    expect(openWindow('second').stoppedBefore(looping)).toBe(true);

    const third = openWindow('third');
    expect(third.stoppedBefore(looping)).toBe(true);
    third.allow(looping);
    expect(third.stoppedBefore(looping)).toBe(false);
    expect(openWindow('fourth').stoppedBefore(looping)).toBe(false);
  });

  it('does not hold content another window is still running', () => {
    const { openWindow, advance } = harness();
    const other = openWindow('other');
    other.begin(looping, running);
    for (let i = 0; i < 10; i++) {
      advance(1_000);
      other.beat();
    }
    expect(openWindow('next').stoppedBefore(looping)).toBe(false);
  });

  it('waits longer before holding content from a window that went quiet while hidden', () => {
    const { openWindow, advance } = harness();
    const background = openWindow('background');
    background.begin(looping, running);
    background.visibilityChanged(false);
    advance(60_000);
    expect(openWindow('throttled').stoppedBefore(looping)).toBe(false);

    advance(PREVIEW_RUN_HIDDEN_STALE_MS);
    expect(openWindow('later').stoppedBefore(looping)).toBe(true);
  });

  it('holds nothing for a window the browser froze on purpose', () => {
    const { openWindow, advance } = harness();
    const background = openWindow('background');
    background.begin(looping, running);
    background.visibilityChanged(false);
    background.pageFrozen();
    advance(PREVIEW_RUN_HIDDEN_STALE_MS * 2);
    expect(openWindow('next').stoppedBefore(looping)).toBe(false);

    background.pageShown();
    expect(openWindow('after-resume').stoppedBefore(looping)).toBe(false);
    advance(PREVIEW_RUN_HIDDEN_STALE_MS + 1);
    expect(openWindow('quiet-after-resume').stoppedBefore(looping)).toBe(true);
  });

  it('keeps a quiet window on record when the stopped mark cannot be written', () => {
    const { openWindow, store, advance } = harness();
    openWindow('frozen').begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS + 1);
    store.refuseStoppedWrites = true;
    expect(openWindow('refused').stoppedBefore(looping)).toBe(false);
    expect(store.readLive().map((entry) => entry.windowId)).toContain('frozen');

    store.refuseStoppedWrites = false;
    expect(openWindow('later').stoppedBefore(looping)).toBe(true);
  });

  it('holds nothing after a window closes normally', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('closing');
    window.begin(looping, running);
    advance(1_000);
    window.beat();
    window.visibilityChanged(false);
    window.pageHidden();
    advance(PREVIEW_RUN_STALE_MS * 10);
    expect(openWindow('next').stoppedBefore(looping)).toBe(false);
  });

  it('holds nothing for a preview whose frame was removed before the window went quiet', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('window');
    let loopingFrameInDocument = true;
    window.begin(healthy, running);
    window.begin(looping, () => loopingFrameInDocument);
    loopingFrameInDocument = false;
    advance(1_000);
    window.beat();
    advance(PREVIEW_RUN_STALE_MS + 1);
    const next = openWindow('next');
    expect(next.stoppedBefore(looping)).toBe(false);
    expect(next.stoppedBefore(healthy)).toBe(true);
  });

  it('keeps content recorded while another frame still shows it', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('window');
    window.begin(looping, () => false);
    window.begin(looping, running);
    advance(1_000);
    window.beat();
    advance(PREVIEW_RUN_STALE_MS + 1);
    expect(openWindow('next').stoppedBefore(looping)).toBe(true);
  });

  it('holds the content when the window is torn down just after its main thread was blocked', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('blocked');
    window.begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS * 4);
    window.beat();
    window.visibilityChanged(false);
    window.pageHidden();
    expect(openWindow('next').stoppedBefore(looping)).toBe(true);
  });

  it('keeps a blocked window on record when its teardown cannot write the stopped mark', () => {
    const { openWindow, store, advance } = harness();
    const window = openWindow('blocked');
    window.begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS * 4);
    store.refuseStoppedWrites = true;
    window.pageHidden();
    expect(store.readLive().map((entry) => entry.windowId)).toContain('blocked');

    store.refuseStoppedWrites = false;
    expect(openWindow('next').stoppedBefore(looping)).toBe(true);
  });

  it('holds the content when the teardown handler is the first thing to run after the block', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('blocked');
    window.begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS * 4);
    window.pageHidden();
    expect(openWindow('next').stoppedBefore(looping)).toBe(true);
  });

  it('holds nothing when the window closes long after a gap, as after waking from sleep', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('slept');
    window.begin(looping, running);
    advance(PREVIEW_RUN_STALE_MS * 100);
    window.beat();
    for (let i = 0; i < 5; i++) {
      advance(1_000);
      window.beat();
    }
    window.pageHidden();
    expect(openWindow('next').stoppedBefore(looping)).toBe(false);
  });

  it('runs again after a held page returns from the back-forward cache', () => {
    const { openWindow, advance } = harness();
    const window = openWindow('cached');
    window.begin(looping, running);
    window.pageHidden();
    advance(PREVIEW_RUN_STALE_MS * 10);
    window.pageShown();
    expect(openWindow('next').stoppedBefore(looping)).toBe(false);
    advance(PREVIEW_RUN_STALE_MS + 1);
    expect(openWindow('quiet-after-return').stoppedBefore(looping)).toBe(true);
  });

  it('forgets held content after thirty days and keeps only the most recent marks', () => {
    const { openWindow, advance } = harness();
    for (let i = 0; i <= PREVIEW_RUN_STOPPED_CAP; i++) {
      openWindow(`frozen-${i}`).begin(previewRunFingerprint(`<p>${i}</p>`), running);
      advance(PREVIEW_RUN_STALE_MS + 1);
      openWindow(`reader-${i}`).stoppedBefore(looping);
    }
    const reader = openWindow('reader');
    expect(reader.stoppedBefore(previewRunFingerprint('<p>0</p>'))).toBe(false);
    expect(reader.stoppedBefore(previewRunFingerprint(`<p>${PREVIEW_RUN_STOPPED_CAP}</p>`))).toBe(
      true,
    );

    advance(PREVIEW_RUN_STOPPED_TTL_MS);
    expect(
      openWindow('month-later').stoppedBefore(
        previewRunFingerprint(`<p>${PREVIEW_RUN_STOPPED_CAP}</p>`),
      ),
    ).toBe(false);
  });
});

describe('previewRunFingerprint', () => {
  it('distinguishes different content of the same length', () => {
    expect(previewRunFingerprint('<p>a</p>')).not.toBe(previewRunFingerprint('<p>b</p>'));
  });
});

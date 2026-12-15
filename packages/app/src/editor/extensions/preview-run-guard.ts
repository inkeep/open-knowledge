import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import { baseWithTail } from '@/lib/browser-storage/scoped-names';
import { localItem, localStorageNames } from '@/lib/browser-storage/web-storage';

export const PREVIEW_RUN_BEAT_MS = 1_000;
export const PREVIEW_RUN_STALE_MS = 5_000;
export const PREVIEW_RUN_TEARDOWN_AFTER_GAP_MS = 2_000;
export const PREVIEW_RUN_HIDDEN_STALE_MS = 3 * 60 * 1_000;
export const PREVIEW_RUN_STOPPED_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
export const PREVIEW_RUN_STOPPED_CAP = 50;

export interface LiveRunRecord {
  readonly beatAt: number;
  readonly visible: boolean;
  readonly runs: readonly string[];
}

export type StoppedRuns = Readonly<Record<string, number>>;

export interface PreviewRunStore {
  readStopped(): StoppedRuns;
  writeStopped(stopped: StoppedRuns): boolean;
  readLive(): readonly { readonly windowId: string; readonly record: LiveRunRecord }[];
  writeLive(windowId: string, record: LiveRunRecord): void;
  removeLive(windowId: string): void;
}

export interface PreviewRunGuardDeps {
  readonly store: PreviewRunStore;
  readonly windowId: string;
  readonly now: () => number;
  readonly visible: boolean;
}

export interface PreviewRunGuard {
  stoppedBefore(fingerprint: string): boolean;
  allow(fingerprint: string): void;
  begin(fingerprint: string, isRunning: () => boolean): void;
  hasRuns(): boolean;
  beat(): void;
  visibilityChanged(visible: boolean): void;
  pageHidden(): void;
  pageFrozen(): void;
  pageShown(): void;
}

export function previewRunFingerprint(content: string): string {
  return `${fnv1aDigest(content)}-${content.length.toString(36)}`;
}

function keptStopped(stopped: StoppedRuns, now: number): Record<string, number> {
  const kept = Object.entries(stopped)
    .filter(([, markedAt]) => now - markedAt < PREVIEW_RUN_STOPPED_TTL_MS)
    .sort(([, a], [, b]) => b - a)
    .slice(0, PREVIEW_RUN_STOPPED_CAP);
  return Object.fromEntries(kept);
}

export function createPreviewRunGuard(deps: PreviewRunGuardDeps): PreviewRunGuard {
  const { store, windowId, now } = deps;
  const runs = new Set<{ readonly fingerprint: string; readonly isRunning: () => boolean }>();
  let visible = deps.visible;
  let lastBeatAt = now();
  let lastBeatVisible = visible;
  let gapEndedAt = Number.NEGATIVE_INFINITY;

  function noteGap(at: number): void {
    if (runs.size > 0 && lastBeatVisible && at - lastBeatAt > PREVIEW_RUN_STALE_MS) {
      gapEndedAt = at;
    }
  }

  function runningFingerprints(): string[] {
    for (const run of runs) if (!run.isRunning()) runs.delete(run);
    return [...new Set(Array.from(runs, (run) => run.fingerprint))];
  }

  function writeOwn(): void {
    const at = now();
    noteGap(at);
    const running = runningFingerprints();
    if (running.length === 0) {
      store.removeLive(windowId);
      return;
    }
    lastBeatAt = at;
    lastBeatVisible = visible;
    store.writeLive(windowId, { beatAt: at, visible, runs: running });
  }

  function markStopped(fingerprints: Iterable<string>): boolean {
    const at = now();
    const stopped = keptStopped(store.readStopped(), at);
    for (const fingerprint of fingerprints) stopped[fingerprint] = at;
    return store.writeStopped(keptStopped(stopped, at));
  }

  function reclaimAbandonedRuns(): void {
    const at = now();
    const abandoned = store
      .readLive()
      .filter(
        ({ windowId: other, record }) =>
          other !== windowId &&
          at - record.beatAt >
            (record.visible ? PREVIEW_RUN_STALE_MS : PREVIEW_RUN_HIDDEN_STALE_MS),
      );
    if (abandoned.length === 0) return;
    if (!markStopped(abandoned.flatMap(({ record }) => record.runs))) return;
    for (const { windowId: other } of abandoned) store.removeLive(other);
  }

  return {
    stoppedBefore(fingerprint) {
      reclaimAbandonedRuns();
      return fingerprint in keptStopped(store.readStopped(), now());
    },
    allow(fingerprint) {
      const stopped = keptStopped(store.readStopped(), now());
      if (!(fingerprint in stopped)) return;
      delete stopped[fingerprint];
      store.writeStopped(stopped);
    },
    begin(fingerprint, isRunning) {
      if (runs.size === 0) {
        lastBeatAt = now();
        lastBeatVisible = visible;
      }
      runs.add({ fingerprint, isRunning });
      writeOwn();
    },
    hasRuns() {
      return runs.size > 0;
    },
    beat() {
      if (runs.size > 0) writeOwn();
    },
    visibilityChanged(nextVisible) {
      noteGap(now());
      visible = nextVisible;
      if (runs.size > 0) writeOwn();
    },
    pageHidden() {
      if (runs.size === 0) return;
      const at = now();
      noteGap(at);
      const running = runningFingerprints();
      const blocked = running.length > 0 && at - gapEndedAt < PREVIEW_RUN_TEARDOWN_AFTER_GAP_MS;
      if (blocked && !markStopped(running)) return;
      store.removeLive(windowId);
    },
    pageFrozen() {
      if (runs.size > 0) store.removeLive(windowId);
    },
    pageShown() {
      if (runs.size === 0) return;
      lastBeatAt = now();
      lastBeatVisible = visible;
      writeOwn();
    },
  };
}

const STORAGE_SCOPE = {
  per: 'app',
  because:
    'a preview that stopped the page is recognized by its content wherever it is opened, in any brain, account or shared file; the names hold fingerprints, never content',
} as const;

const KEYBOARD_STOP_SCOPE = {
  per: 'app',
  because:
    'a preview that took the keyboard on its own is recognized by its content wherever it is opened, in any brain, account or shared file; the names hold fingerprints, never content',
} as const;

const STOPPED_BASE = 'ok-preview-runs-stopped-v1';
const KEYBOARD_STOPPED_BASE = 'ok-preview-keyboard-stopped-v1';
const LIVE_BASE = 'ok-preview-runs-live-v1';

function parseJson(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function parseStopped(value: string | null): StoppedRuns {
  const parsed = parseJson(value);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, number] =>
        typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  );
}

function parseLive(value: string | null): LiveRunRecord | undefined {
  const parsed = parseJson(value);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { beatAt, visible, runs } = parsed as Record<string, unknown>;
  if (typeof beatAt !== 'number' || typeof visible !== 'boolean' || !Array.isArray(runs)) {
    return undefined;
  }
  return { beatAt, visible, runs: runs.filter((run) => typeof run === 'string') };
}

function liveItem(windowId: string) {
  return localItem(baseWithTail(LIVE_BASE, [windowId]), STORAGE_SCOPE);
}

export const localPreviewRunStore: PreviewRunStore = {
  readStopped() {
    return parseStopped(localItem(STOPPED_BASE, STORAGE_SCOPE).read());
  },
  writeStopped(stopped) {
    const item = localItem(STOPPED_BASE, STORAGE_SCOPE);
    return Object.keys(stopped).length === 0 ? item.remove() : item.write(JSON.stringify(stopped));
  },
  readLive() {
    const prefix = `${LIVE_BASE}:`;
    return localStorageNames()
      .filter((name) => name.startsWith(prefix))
      .flatMap((name) => {
        const windowId = decodeURIComponent(name.slice(prefix.length));
        const record = parseLive(liveItem(windowId).read());
        return record === undefined ? [] : [{ windowId, record }];
      });
  },
  writeLive(windowId, record) {
    liveItem(windowId).write(JSON.stringify(record));
  },
  removeLive(windowId) {
    liveItem(windowId).remove();
  },
};

function keyboardStopsItem() {
  return localItem(KEYBOARD_STOPPED_BASE, KEYBOARD_STOP_SCOPE);
}

function readKeyboardStops(): Record<string, number> {
  return keptStopped(parseStopped(keyboardStopsItem().read()), Date.now());
}

function writeKeyboardStops(stopped: Record<string, number>): void {
  const item = keyboardStopsItem();
  if (Object.keys(stopped).length === 0) item.remove();
  else item.write(JSON.stringify(keptStopped(stopped, Date.now())));
}

// precedent #project-scope-as-one-unit app-wide: a keyboard stop is keyed by content, not by project
const sessionKeyboardStops = new Set<string>();
const keyboardStopListeners = new Set<(fingerprint: string) => void>();

export const previewKeyboardStops = {
  has(fingerprint: string): boolean {
    return sessionKeyboardStops.has(fingerprint) || fingerprint in readKeyboardStops();
  },
  add(fingerprint: string): void {
    sessionKeyboardStops.add(fingerprint);
    writeKeyboardStops({ ...readKeyboardStops(), [fingerprint]: Date.now() });
    for (const listener of keyboardStopListeners) listener(fingerprint);
  },
  remove(fingerprint: string): void {
    sessionKeyboardStops.delete(fingerprint);
    const stopped = readKeyboardStops();
    if (!(fingerprint in stopped)) return;
    delete stopped[fingerprint];
    writeKeyboardStops(stopped);
  },
  subscribe(listener: (fingerprint: string) => void): () => void {
    keyboardStopListeners.add(listener);
    return () => keyboardStopListeners.delete(listener);
  },
};

function installWindowGuard(): PreviewRunGuard {
  const guard = createPreviewRunGuard({
    store: localPreviewRunStore,
    windowId: crypto.randomUUID(),
    now: Date.now,
    visible: document.visibilityState === 'visible',
  });
  let timer: ReturnType<typeof setInterval> | undefined;
  const syncBeat = () => {
    if (guard.hasRuns() && timer === undefined) {
      timer = setInterval(() => {
        guard.beat();
        syncBeat();
      }, PREVIEW_RUN_BEAT_MS);
    } else if (!guard.hasRuns() && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  document.addEventListener('visibilitychange', () =>
    guard.visibilityChanged(document.visibilityState === 'visible'),
  );
  window.addEventListener('pagehide', () => guard.pageHidden());
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) guard.pageShown();
  });
  document.addEventListener('freeze', () => guard.pageFrozen());
  document.addEventListener('resume', () => guard.pageShown());
  return {
    ...guard,
    begin(fingerprint, isRunning) {
      guard.begin(fingerprint, isRunning);
      syncBeat();
    },
    beat() {
      guard.beat();
      syncBeat();
    },
  };
}

// precedent #project-scope-as-one-unit app-wide: this window's preview runs are keyed by content, not by project
let windowGuard: PreviewRunGuard | undefined;

export function windowPreviewRunGuard(): PreviewRunGuard {
  windowGuard ??= installWindowGuard();
  return windowGuard;
}

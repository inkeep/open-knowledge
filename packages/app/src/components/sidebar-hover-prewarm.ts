import { isSystemDoc } from '@/editor/is-system-doc';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { mark } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';
import { recordPrewarm } from './prewarm-correlation';

export const HOVER_INTENT_MS = readNumericOverride('HOVER_INTENT_MS', 80);
const MAX_CONCURRENT_PREWARMS = 3;
const MAX_ALREADY_PREWARMED = 20;

type PrewarmFn = (documentPath: string) => string | null;

interface PendingEntry {
  timer: ReturnType<typeof setTimeout>;
  prewarm: PrewarmFn;
}

const pendingTimers = new Map<string, PendingEntry>();
const inflight = new Set<string>();
const queued: Array<{ documentPath: string; prewarm: PrewarmFn }> = [];
const alreadyPrewarmed = new Map<string, true>();

function markAlreadyPrewarmed(documentPath: string): void {
  alreadyPrewarmed.delete(documentPath);
  alreadyPrewarmed.set(documentPath, true);
  while (alreadyPrewarmed.size > MAX_ALREADY_PREWARMED) {
    const oldest = alreadyPrewarmed.keys().next().value;
    if (oldest === undefined) break;
    alreadyPrewarmed.delete(oldest);
  }
}

function finishInflight(documentPath: string): void {
  inflight.delete(documentPath);
  drainQueue();
}

function emitPrewarmSuccess(documentPath: string, poolEventId: string): void {
  const t = Date.now();
  mark('ok/sidebar/prewarm-success', { documentPath, t, poolEventId });
  recordPrewarm(documentPath, poolEventId, t);
}

function drainQueue(): void {
  while (inflight.size < MAX_CONCURRENT_PREWARMS && queued.length > 0) {
    const next = queued.shift();
    if (!next) break;
    if (alreadyPrewarmed.has(next.documentPath)) continue;
    inflight.add(next.documentPath);
    markAlreadyPrewarmed(next.documentPath);
    try {
      const poolEventId = next.prewarm(next.documentPath);
      if (poolEventId) emitPrewarmSuccess(next.documentPath, poolEventId);
    } catch (err) {
      mark('ok/sidebar/prewarm-failed', {
        documentPath: next.documentPath,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      finishInflight(next.documentPath);
    }
  }
}

export function scheduleHoverPrewarm(documentPath: string, prewarm: PrewarmFn): void {
  if (isSystemDoc(documentPath)) return;
  if (alreadyPrewarmed.has(documentPath)) return;
  const prior = pendingTimers.get(documentPath);
  if (prior) clearTimeout(prior.timer);

  const timer = setTimeout(() => {
    pendingTimers.delete(documentPath);
    if (inflight.size >= MAX_CONCURRENT_PREWARMS) {
      queued.push({ documentPath, prewarm });
      return;
    }
    markAlreadyPrewarmed(documentPath);
    inflight.add(documentPath);
    try {
      const poolEventId = prewarm(documentPath);
      if (poolEventId) emitPrewarmSuccess(documentPath, poolEventId);
    } catch (err) {
      mark('ok/sidebar/prewarm-failed', {
        documentPath,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      finishInflight(documentPath);
    }
  }, HOVER_INTENT_MS);

  pendingTimers.set(documentPath, { timer, prewarm });
}

export function cancelHoverPrewarm(documentPath: string): void {
  const pending = pendingTimers.get(documentPath);
  if (pending) {
    clearTimeout(pending.timer);
    pendingTimers.delete(documentPath);
  }
}

function clearSidebarHoverPrewarm(): void {
  for (const { timer } of pendingTimers.values()) {
    clearTimeout(timer);
  }
  pendingTimers.clear();
  inflight.clear();
  queued.length = 0;
  alreadyPrewarmed.clear();
}

registerBrainScopeReset(clearSidebarHoverPrewarm);

export function __resetSidebarHoverPrewarmForTests(): void {
  clearSidebarHoverPrewarm();
}

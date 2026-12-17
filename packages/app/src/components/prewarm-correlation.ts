import { mark } from '@/lib/perf';
import { readNumericOverride } from '@/lib/perf/env-override';

interface RecentPrewarm {
  poolEventId: string;
  emittedAt: number;
}

const recentPrewarms = new Map<string, RecentPrewarm>();
let sweepTimer: ReturnType<typeof setTimeout> | null = null;

function getTtlMs(): number {
  return readNumericOverride('PREWARM_CORRELATION_WINDOW_MS', 5_000);
}

function scheduleSweep(): void {
  if (sweepTimer !== null) return;
  const cadence = Math.max(50, Math.floor(getTtlMs() / 2));
  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    sweepExpired(Date.now());
    if (recentPrewarms.size > 0) scheduleSweep();
  }, cadence);
}

function sweepExpired(now: number): void {
  const ttl = getTtlMs();
  for (const [documentPath, entry] of recentPrewarms) {
    if (now - entry.emittedAt >= ttl) {
      recentPrewarms.delete(documentPath);
      mark.count('ok/sidebar/prewarm', { hit: false });
    }
  }
}

export function recordPrewarm(
  documentPath: string,
  poolEventId: string,
  now: number = Date.now(),
): void {
  if (recentPrewarms.has(documentPath)) {
    mark.count('ok/sidebar/prewarm', { hit: false });
  }
  recentPrewarms.set(documentPath, { poolEventId, emittedAt: now });
  scheduleSweep();
}

export function consumePrewarmClick(
  documentPath: string,
  poolEventId: string,
  now: number = Date.now(),
): boolean {
  const record = recentPrewarms.get(documentPath);
  if (!record) return false;
  if (record.poolEventId !== poolEventId) return false;
  if (now - record.emittedAt >= getTtlMs()) return false;
  recentPrewarms.delete(documentPath);
  mark('ok/sidebar/prewarm-clicked', { documentPath, t: now, poolEventId });
  mark.count('ok/sidebar/prewarm', { hit: true });
  return true;
}

export function __peekPrewarmRecord(documentPath: string): RecentPrewarm | undefined {
  return recentPrewarms.get(documentPath);
}

export function __resetPrewarmCorrelation(): void {
  recentPrewarms.clear();
  if (sweepTimer !== null) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
}

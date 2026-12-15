import type { FirstImportProgress } from './local-brain-page-inputs';

const PHASE_SPANS: Record<FirstImportProgress['phase'], readonly [number, number]> = {
  scanning: [0, 2],
  importing: [2, 85],
  verifying: [85, 98],
  activating: [98, 100],
};

const ESTIMATE_MIN_ELAPSED_MS = 5_000;
const ESTIMATE_MIN_DOCUMENTS = 20;
const VERIFY_TIME_FACTOR = 1.15;

export function importProgressPercent(progress: FirstImportProgress): number {
  const [from, to] = PHASE_SPANS[progress.phase];
  const fraction = progress.total > 0 ? Math.min(1, progress.done / progress.total) : 0;
  return Math.round(from + (to - from) * fraction);
}

export interface ImportRateSample {
  readonly at: number;
  readonly done: number;
}

export function estimateImportRemainingMs(
  progress: FirstImportProgress,
  first: ImportRateSample | null,
  now: number,
): number | null {
  if (progress.phase !== 'importing' || first === null) return null;
  const elapsed = now - first.at;
  const imported = progress.done - first.done;
  if (elapsed < ESTIMATE_MIN_ELAPSED_MS || imported < ESTIMATE_MIN_DOCUMENTS) return null;
  const remaining = Math.max(0, progress.total - progress.done);
  return Math.round((remaining / imported) * elapsed * VERIFY_TIME_FACTOR);
}

export function nextImportRateSample(
  previous: ImportRateSample | null,
  progress: FirstImportProgress,
  now: number,
): ImportRateSample | null {
  if (progress.phase !== 'importing') return null;
  return previous ?? { at: now, done: progress.done };
}

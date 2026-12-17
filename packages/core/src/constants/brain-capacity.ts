export const DO_SQLITE_LIMIT_BYTES = 10_000_000_000;

export const CAPACITY_THRESHOLDS = {
  warn: 0.7,
  critical: 0.85,
  exhausted: 0.95,
  hysteresis: 0.03,
} as const;

const BASIS_POINTS = 10_000;

export function thresholdOf(limit: number, fraction: number): number {
  return Math.ceil((limit * Math.round(fraction * BASIS_POINTS)) / BASIS_POINTS);
}

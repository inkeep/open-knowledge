const WAIT_FAILURE_REPORT_MS = 1_000;

export function caseTimeLeft(caseMs: number): (reservedMs?: number) => number {
  const end = performance.now() + caseMs - WAIT_FAILURE_REPORT_MS;
  return (reservedMs = 0) => end - performance.now() - reservedMs;
}

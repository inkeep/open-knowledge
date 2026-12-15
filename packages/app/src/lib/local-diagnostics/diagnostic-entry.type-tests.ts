import type { LocalDiagnosticEntry } from './diagnostic-entry';

const traceId = 'ab'.repeat(16);

export const closeWithCode: LocalDiagnosticEntry = {
  at: 0,
  kind: 'connection',
  phase: 'close',
  traceId,
  code: 1006,
};

export const openWithCode: LocalDiagnosticEntry = {
  at: 0,
  kind: 'connection',
  phase: 'open',
  traceId,
  // @ts-expect-error a connection code belongs to a close only, as in the diagnostics contract
  code: 1006,
};

export const otherPhase: LocalDiagnosticEntry = {
  at: 0,
  kind: 'connection',
  // @ts-expect-error a connection phase is open or close, as in the diagnostics contract
  phase: 'synced',
  traceId,
};

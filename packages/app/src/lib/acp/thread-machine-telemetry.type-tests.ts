import type { RequestEndedRecord } from './pending-requests';
import type { PendingRequestLabel } from './thread-machine-telemetry';

export const refusedWithReason: RequestEndedRecord = {
  request: 'retry',
  ending: 'refused',
  durationMs: 40,
  code: 'not-ready',
  reason: 'retrying',
};

export const droppedLabel: PendingRequestLabel = 'channel-dropped';
export const refusedLabel: PendingRequestLabel = 'refused:not-ready:retrying';

export const answeredWithCode: RequestEndedRecord = {
  request: 'resume',
  ending: 'answered',
  durationMs: 10,
  // @ts-expect-error -- only a refusal carries a code, so an answered request has none to label.
  code: 'internal',
};

// @ts-expect-error -- a refusal always names the code the host refused with.
export const refusedWithoutCode: RequestEndedRecord = {
  request: 'create',
  ending: 'refused',
  durationMs: 10,
};

// @ts-expect-error -- an answered request carries no code in its label.
export const answeredLabel: PendingRequestLabel = 'answered:internal';

// @ts-expect-error -- a refusal label names a code the protocol defines.
export const unknownCodeLabel: PendingRequestLabel = 'refused:teapot';

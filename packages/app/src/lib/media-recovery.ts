import { ASSET_LINK_MIN_EXPIRY_AGE_MS } from '@inkeep/openknowledge-core/constants/asset-links';

export const MEDIA_RECOVERY_SIGNALS = ['error', 'stalled', 'seeked'] as const;

type MediaRecoverySignal = (typeof MEDIA_RECOVERY_SIGNALS)[number];

export type MediaSignalVerdict = 'reload' | 'give-up' | 'ignore';

export interface MediaSignalInput {
  signal: MediaRecoverySignal;
  sourceAgeMs: number;
  seeking: boolean;
  readyState: number;
  currentTimeBuffered: boolean;
}

const HAVE_CURRENT_DATA = 2;

const YOUNG_SOURCE_VERDICT = {
  error: 'give-up',
  stalled: 'ignore',
  seeked: 'ignore',
} as const satisfies Record<MediaRecoverySignal, MediaSignalVerdict>;

function isIgnorableSignal(input: Omit<MediaSignalInput, 'sourceAgeMs'>): boolean {
  if (input.signal === 'stalled') return input.seeking && input.readyState >= HAVE_CURRENT_DATA;
  if (input.signal === 'seeked') return input.currentTimeBuffered;
  return false;
}

export function classifyMediaSignal(input: MediaSignalInput): MediaSignalVerdict {
  if (isIgnorableSignal(input)) return 'ignore';
  if (input.sourceAgeMs >= ASSET_LINK_MIN_EXPIRY_AGE_MS) return 'reload';
  return YOUNG_SOURCE_VERDICT[input.signal];
}

export type LinkedMediaSignalInput = Omit<MediaSignalInput, 'sourceAgeMs'> & {
  readonly linkExpired: boolean;
};

export function classifyLinkedMediaSignal(input: LinkedMediaSignalInput): 'load-failed' | 'ignore' {
  if (input.signal === 'error') return 'load-failed';
  if (isIgnorableSignal(input)) return 'ignore';
  return input.linkExpired ? 'load-failed' : 'ignore';
}

export function isTimeBuffered(buffered: TimeRanges, time: number): boolean {
  for (let index = 0; index < buffered.length; index++) {
    if (time >= buffered.start(index) && time <= buffered.end(index)) return true;
  }
  return false;
}

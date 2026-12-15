import type { ArchivePruneRun } from './archive-prune.ts';
import type { ArchivePrunePassPrune } from './archive-prune-pass.ts';
import type { ArchiveSealRun } from './archive-seal.ts';
import type { CleanupRun } from './cleanup.ts';
import type { CleanupPassRun } from './cleanup-pass.ts';
import type { SealPass } from './seal-pass.ts';

type DoclogResult =
  | ArchiveSealRun['outcome']
  | ArchivePruneRun['outcome']
  | ArchivePrunePassPrune['outcome']
  | SealPass['outcome']
  | CleanupRun['outcome']
  | CleanupPassRun['outcome'];

const SPAN_OUTCOMES = {
  idle: 'ok',
  waiting: 'ok',
  ran: 'ok',
  committed: 'ok',
  truncated: 'ok',
  verified: 'ok',
  progressed: 'ok',
  erased: 'ok',
  entries: 'ok',
  blocked: 'refused',
  backoff: 'refused',
  'backed-off': 'refused',
  'gave-up': 'refused',
  'too-large': 'refused',
  'verify-failed': 'refused',
  'fence-rejected': 'refused',
  'deleted-during-seal': 'refused',
  incomplete: 'refused',
  'over-budget': 'refused',
  parked: 'refused',
  unavailable: 'refused',
  refused: 'refused',
} as const satisfies Record<DoclogResult, 'ok' | 'refused'>;

export function doclogSpanOutcome(result: DoclogResult): 'ok' | 'refused' {
  return SPAN_OUTCOMES[result];
}

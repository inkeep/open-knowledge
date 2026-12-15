import type { ArchivePruneRun as PruneRun } from './archive-prune.ts';
import type { ArchivePrunePassPrune as PrunePassPrune } from './archive-prune-pass.ts';
import type { ArchiveSealRun } from './archive-seal.ts';
import type { CleanupRun } from './cleanup.ts';
import type { CleanupPassRun } from './cleanup-pass.ts';
import type { SealPass } from './seal-pass.ts';

type SealPassRun = Extract<SealPass, { readonly outcome: 'ran' }>['run'];
type PrunePassRun = Extract<PrunePassPrune, { readonly outcome: 'ran' }>['run'];

declare const committed: Extract<ArchiveSealRun, { readonly outcome: 'committed' }>;
const _committedRun: SealPassRun = committed;
void _committedRun;

// @ts-expect-error -- a seal that backed off is reported as a backed-off pass, never as a run.
const _sealBackoff: SealPassRun = { outcome: 'backoff' };
void _sealBackoff;

declare const incomplete: Extract<ArchiveSealRun, { readonly outcome: 'incomplete' }>;
// @ts-expect-error -- an incomplete seal commit is reported as a backed-off pass, never as a run.
const _sealIncomplete: SealPassRun = incomplete;
void _sealIncomplete;

declare const truncated: Extract<PruneRun, { readonly outcome: 'truncated' }>;
const _truncatedRun: PrunePassRun = truncated;
void _truncatedRun;

declare const unavailable: Extract<PruneRun, { readonly outcome: 'unavailable' }>;
// @ts-expect-error -- a prune the archive could not serve is reported as a backed-off pass, never as a run.
const _pruneUnavailable: PrunePassRun = unavailable;
void _pruneUnavailable;

type CleanupPassRanRun = Extract<CleanupPassRun, { readonly outcome: 'ran' }>['run'];

declare const erased: Extract<CleanupRun, { readonly outcome: 'erased' }>;
const _erasedRun: CleanupPassRanRun = erased;
void _erasedRun;

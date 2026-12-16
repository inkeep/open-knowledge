import {
  cloudFolderHoldCauses,
  isFolderSyncRegistrationPending,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  earlierSpelledFolderSyncOperationKind,
  FOLDER_SYNC_OPERATION_KINDS,
  type FolderSyncOperationKind,
  type FolderSyncOperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import { onTelemetryShutdown } from '@inkeep/openknowledge-server/telemetry';
import type {
  BatchObservableResult,
  Counter,
  Histogram,
  ObservableGauge,
} from '@opentelemetry/api';
import {
  SAFETY_HOLD_KINDS,
  type SafetyHold,
  type SafetyHoldKind,
} from './binding-safety/safety-model.ts';
import { SYMLINK_DISK_FORMS, type SymlinkDiskForm } from './symlink-custody.ts';
import { daemonMeter } from './telemetry.ts';

const SETTLING_ENDS = ['published', 'review', 'held', 'quiet'] as const;

export type SettlingEnd = (typeof SETTLING_ENDS)[number];

const REVIEW_EVENTS = [
  'created',
  'refreshed',
  'approved',
  'rejected',
  'kept-paused',
  'resumed',
] as const;

type ReviewEvent = (typeof REVIEW_EVENTS)[number];

const BATCH_ORIGINS = ['approved', 'automatic'] as const;

type BatchOrigin = (typeof BATCH_ORIGINS)[number];

const INTERRUPT_CAUSES = [
  'refused',
  'unknown',
  'failed',
  'held',
  'local-changed',
  'not-supported',
  'client-outdated',
  'recovery',
] as const;

type InterruptCause = (typeof INTERRUPT_CAUSES)[number];

const REFUSAL_REASON_LABELS: Readonly<Record<FolderSyncOperationRefusalReason, true>> = {
  stale_version: true,
  identity_changed: true,
  invalid_name: true,
  destination_conflict: true,
  parent_changed: true,
  dependency_changed: true,
  dependency_not_applied: true,
  content_mismatch: true,
  document_too_large: true,
  permission_changed: true,
  storage_full: true,
  storage_limit_reached: true,
  batch_sealed: true,
  folder_not_empty: true,
  symlink_outside_brain: true,
  symlink_loop: true,
  symlink_kind_mismatch: true,
  symlink_reserved_path: true,
  symlink_into_own_ancestor: true,
};

const REFUSAL_REASON_FALLBACK = 'other';

const OPERATION_KIND_FALLBACK = 'other';

const OPERATION_KIND_LABEL_VALUES: readonly string[] = FOLDER_SYNC_OPERATION_KINDS.map(
  earlierSpelledFolderSyncOperationKind,
);

const OPERATION_KIND_LABELS: ReadonlySet<string> = new Set(OPERATION_KIND_LABEL_VALUES);

const DISK_LINK_CHANGES = ['written', 'removed', 'imported', 'refused', 'delete-refused'] as const;

type DiskLinkChange = (typeof DISK_LINK_CHANGES)[number];

export const FOLDER_SYNC_METRIC_LABELS: Readonly<Record<string, readonly string[]>> = {
  hold: SAFETY_HOLD_KINDS,
  outcome: SETTLING_ENDS,
  event: REVIEW_EVENTS,
  reason: [...Object.keys(REFUSAL_REASON_LABELS), REFUSAL_REASON_FALLBACK],
  operation: [...OPERATION_KIND_LABEL_VALUES, OPERATION_KIND_FALLBACK],
  origin: BATCH_ORIGINS,
  cause: INTERRUPT_CAUSES,
  change: DISK_LINK_CHANGES,
  form: SYMLINK_DISK_FORMS,
};

const WAIT_BOUNDARIES_MS = [
  1_000, 1_100, 1_250, 1_500, 2_000, 3_000, 5_000, 10_000, 30_000, 60_000, 300_000, 900_000,
  3_600_000,
];

const HOLD_BOUNDARIES_MS = [
  1_000, 10_000, 60_000, 300_000, 900_000, 3_600_000, 14_400_000, 86_400_000, 604_800_000,
];

export interface SafetyTelemetrySource {
  holds(): readonly SafetyHold[];
}

interface FolderSyncInstruments {
  readonly holdsRaised: Counter;
  readonly holdDuration: Histogram;
  readonly settlingWait: Histogram;
  readonly publicationLatency: Histogram;
  readonly reviews: Counter;
  readonly refusals: Counter;
  readonly interruptedBatches: Counter;
  readonly diskLinks: Counter;
  readonly activeHolds: ObservableGauge;
  readonly unknownOutcomes: ObservableGauge;
  readonly unknownOutcomeAge: ObservableGauge;
}

const sources = new Set<SafetyTelemetrySource>();

let instruments: FolderSyncInstruments | null = null;

onTelemetryShutdown(() => {
  instruments = null;
});

function pendingOutcomes(hold: SafetyHold): number {
  return cloudFolderHoldCauses(hold).reduce((total, { detail }) => {
    const pending = detail.pending;
    if (isFolderSyncRegistrationPending(detail)) return total;
    return (
      total +
      (typeof pending === 'number' && Number.isSafeInteger(pending) && pending >= 0 ? pending : 1)
    );
  }, 0);
}

function observeSources(result: BatchObservableResult, made: FolderSyncInstruments): void {
  const now = Date.now();
  const active = new Map<SafetyHoldKind, number>(SAFETY_HOLD_KINDS.map((kind) => [kind, 0]));
  let unknown = 0;
  let oldestMs = 0;
  for (const source of sources) {
    let holds: readonly SafetyHold[];
    try {
      holds = source.holds();
    } catch {
      continue;
    }
    for (const hold of holds) {
      active.set(hold.kind, (active.get(hold.kind) ?? 0) + 1);
      if (hold.kind !== 'outcome-checking') continue;
      const pending = pendingOutcomes(hold);
      unknown += pending;
      if (pending > 0) oldestMs = Math.max(oldestMs, now - hold.since);
    }
  }
  for (const [hold, count] of active) result.observe(made.activeHolds, count, { hold });
  result.observe(made.unknownOutcomes, unknown);
  result.observe(made.unknownOutcomeAge, oldestMs);
}

function folderSyncInstruments(): FolderSyncInstruments {
  if (instruments !== null) return instruments;
  const meter = daemonMeter();
  const made: FolderSyncInstruments = {
    holdsRaised: meter.createCounter('ok.daemon.folder_sync.holds_raised_total', {
      description: 'Folder sync pauses raised, by hold kind',
    }),
    holdDuration: meter.createHistogram('ok.daemon.folder_sync.hold_duration_ms', {
      description:
        'How long a folder sync pause lasted when it cleared, by hold kind, measured from when it was first raised, across restarts. For outcome-checking it includes waiting for batch registration or recovering unknown operation outcomes.',
      unit: 'ms',
      advice: { explicitBucketBoundaries: HOLD_BOUNDARIES_MS },
    }),
    settlingWait: meter.createHistogram('ok.daemon.folder_sync.settling_wait_ms', {
      description:
        'How long a binding waited for local changes to finish, from its first relevant activity until settling ended, by how it ended: published, review, held or quiet',
      unit: 'ms',
      advice: { explicitBucketBoundaries: WAIT_BOUNDARIES_MS },
    }),
    publicationLatency: meter.createHistogram('ok.daemon.folder_sync.publication_latency_ms', {
      description:
        'Time from the last relevant local activity of a settled episode until its changes finished publishing',
      unit: 'ms',
      advice: { explicitBucketBoundaries: WAIT_BOUNDARIES_MS },
    }),
    reviews: meter.createCounter('ok.daemon.folder_sync.reviews_total', {
      description:
        'Bulk change review lifecycle events, by event: created, refreshed, approved, rejected, kept-paused or resumed',
    }),
    refusals: meter.createCounter('ok.daemon.folder_sync.operation_refusals_total', {
      description:
        'Folder sync operations the cloud refused without applying them, by refusal reason, operation kind and batch origin',
    }),
    interruptedBatches: meter.createCounter('ok.daemon.folder_sync.interrupted_batches_total', {
      description:
        'Folder sync batches stopped before every operation ran, by batch origin and what stopped them',
    }),
    diskLinks: meter.createCounter('ok.daemon.folder_sync.disk_links_total', {
      description:
        'Links folder sync wrote into or removed from the bound folder, disk links it imported into the project or that the cloud refused, and link deletes made on disk that the cloud refused, by change and by disk form',
    }),
    activeHolds: meter.createObservableGauge('ok.daemon.folder_sync.active_holds', {
      description: 'Folder sync bindings in this process currently paused by each hold kind',
      unit: '{binding}',
    }),
    unknownOutcomes: meter.createObservableGauge('ok.daemon.folder_sync.unknown_outcomes', {
      description:
        'Folder sync operations whose outcome is still being checked with the cloud, across the bindings in this process',
      unit: '{operation}',
    }),
    unknownOutcomeAge: meter.createObservableGauge('ok.daemon.folder_sync.unknown_outcome_age_ms', {
      description:
        'Age of the oldest pause with an unknown sent operation outcome across the bindings in this process, 0 when no sent outcomes are pending',
      unit: 'ms',
    }),
  };
  meter.addBatchObservableCallback(
    (result) => observeSources(result, made),
    [made.activeHolds, made.unknownOutcomes, made.unknownOutcomeAge],
  );
  instruments = made;
  return made;
}

export function registerSafetyTelemetrySource(source: SafetyTelemetrySource): () => void {
  folderSyncInstruments();
  sources.add(source);
  return () => {
    sources.delete(source);
  };
}

export function recordHoldTransitions(
  previous: readonly SafetyHold[],
  current: readonly SafetyHold[],
  nowMs: number = Date.now(),
): void {
  const before = new Set(previous.map((hold) => hold.kind));
  const after = new Set(current.map((hold) => hold.kind));
  const made = folderSyncInstruments();
  for (const hold of current)
    if (!before.has(hold.kind)) made.holdsRaised.add(1, { hold: hold.kind });
  for (const hold of previous)
    if (!after.has(hold.kind))
      made.holdDuration.record(Math.max(0, nowMs - hold.since), { hold: hold.kind });
}

export function recordSettlingWait(waitedMs: number, outcome: SettlingEnd): void {
  folderSyncInstruments().settlingWait.record(Math.max(0, waitedMs), { outcome });
}

export function recordPublicationLatency(latencyMs: number): void {
  folderSyncInstruments().publicationLatency.record(Math.max(0, latencyMs));
}

export function countReviewEvent(event: ReviewEvent): void {
  folderSyncInstruments().reviews.add(1, { event });
}

function refusalReasonLabel(reason: string): string {
  return Object.hasOwn(REFUSAL_REASON_LABELS, reason) ? reason : REFUSAL_REASON_FALLBACK;
}

function operationLabel(kind: string): string {
  return OPERATION_KIND_LABELS.has(kind) ? kind : OPERATION_KIND_FALLBACK;
}

export function countOperationRefusal(
  reason: string,
  operation: FolderSyncOperationKind,
  origin: BatchOrigin,
): void {
  folderSyncInstruments().refusals.add(1, {
    reason: refusalReasonLabel(reason),
    operation: operationLabel(earlierSpelledFolderSyncOperationKind(operation)),
    origin,
  });
}

export function countDiskLink(change: DiskLinkChange, form: SymlinkDiskForm): void {
  folderSyncInstruments().diskLinks.add(1, { change, form });
}

export function countInterruptedBatch(origin: BatchOrigin, cause: InterruptCause): void {
  folderSyncInstruments().interruptedBatches.add(1, { origin, cause });
}

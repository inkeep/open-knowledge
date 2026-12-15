import { ASSET_EXTENSIONS, SUPPORTED_DOC_EXTENSIONS } from '@inkeep/openknowledge-core';
import type {
  CloudFolderNoticeReason,
  CloudFolderRecoveryRearmCause,
  CloudFolderRecoveryStop,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  initTelemetry,
  onTelemetryShutdown,
  shutdownTelemetry,
} from '@inkeep/openknowledge-server/telemetry';
import {
  type Counter,
  context,
  type Gauge,
  type Meter,
  metrics,
  propagation,
  trace,
} from '@opentelemetry/api';
import type {
  DivergenceCause,
  HoldReason,
  Lane,
  LinkFixTrigger,
  SyncMode,
  UploadEndMode,
} from './asset-model.ts';
import type { StuckOwner, StuckReason, UploadFileStatus } from './events.ts';
import type { RouteOutcome } from './lane.ts';
import type { PublicationExchangeFallback } from './publication-exchange.ts';
import type { PublicationLinkFallback } from './publication-link-replace.ts';

declare const routedExtBrand: unique symbol;

export type RoutedExt = string & { readonly [routedExtBrand]: true };

const NO_EXTENSION = 'none' as RoutedExt;

const UNLISTED_EXTENSION = 'other' as RoutedExt;

const ROUTED_EXTENSIONS: ReadonlySet<string> = new Set([
  ...ASSET_EXTENSIONS,
  ...SUPPORTED_DOC_EXTENSIONS.map((ext) => ext.slice(1)),
]);

export function routedExtOf(relPath: string): RoutedExt {
  const name = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return NO_EXTENSION;
  const ext = name.slice(dot + 1).toLowerCase();
  return ROUTED_EXTENSIONS.has(ext) ? (ext as RoutedExt) : UNLISTED_EXTENSION;
}

const ASSET_EVENT_COUNTERS = [
  'materialized',
  'fetched',
  'replaced',
  'trashed',
  'digest_mismatch',
  'upload_recreated',
  'upload_discarded',
  'upload_digest_mismatch',
] as const;

export type AssetEventCounter = (typeof ASSET_EVENT_COUNTERS)[number];

export type RenameDirection = 'local' | 'remote';

export type UploadNudgeOutcome = 'create-sent' | 'already-synced' | 'changed';

export type LinkFixOutcome =
  | 'rewritten'
  | 'already-linked'
  | 'removed'
  | 'page-gone'
  | 'refused'
  | 'not-linked';

export type LinkWorkTrigger = LinkFixTrigger | 'remove';

export type FailureNoticeTransition = 'raised' | 'resolved';

type UploadAnswer = 'completed' | 'deduped';

export type DrainTrigger = 'settled' | 'resumed';

type OwnerHoldSource = 'owner-check' | 'not-uploader' | 'principal-mismatch';

type OwedEndTransition = 'recorded' | 'replayed' | 'refused';

type DiskFullHoldTransition = 'armed' | 'released';

type StagingRecoveryOutcome = 'removed' | 'kept' | 'failed';

const ASSET_ROOT_BY_MODE = {
  'two-way': 'folder',
  'upload-only': 'staging',
} as const satisfies Record<SyncMode, string>;

const DAEMON_SERVICE_NAME = 'openknowledge-daemon';

export function initDaemonTelemetry(): void {
  process.env.OTEL_SERVICE_NAME ||= DAEMON_SERVICE_NAME;
  initTelemetry();
}

export { shutdownTelemetry as shutdownDaemonTelemetry };

export function daemonMeter(): Meter {
  return metrics.getMeter(DAEMON_SERVICE_NAME);
}

export function traceHeaders(base: Record<string, string> = {}): Record<string, string> {
  const headers = { ...base };
  propagation.inject(context.active(), headers);
  return headers;
}

export function traceQueryParams(url: string): string {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  if (carrier.traceparent === undefined) return url;
  const sep = url.includes('?') ? '&' : '?';
  const params = [`traceparent=${encodeURIComponent(carrier.traceparent)}`];
  if (carrier.tracestate !== undefined) {
    params.push(`tracestate=${encodeURIComponent(carrier.tracestate)}`);
  }
  return `${url}${sep}${params.join('&')}`;
}

interface DaemonCounters {
  readonly mergeOutcomes: Counter;
  readonly echoHits: Counter;
  readonly bindRefusals: Counter;
  readonly notices: Counter;
  readonly recoveries: Counter;
  readonly docStuck: Counter;
  readonly docUnstuck: Counter;
  readonly repairs: Counter;
  readonly recoveryStarts: Counter;
  readonly recoveryStops: Counter;
  readonly recoveryRearms: Counter;
  readonly reachabilityTransitions: Counter;
  readonly renameGuards: Counter;
  readonly assetRouted: Counter;
  readonly assetEvents: Readonly<Record<AssetEventCounter, Counter>>;
  readonly assetRenamed: Counter;
  readonly assetTrashedBytes: Counter;
  readonly assetDiverged: Counter;
  readonly assetRefused: Counter;
  readonly assetEchoHits: Counter;
  readonly assetLinkFixes: Counter;
  readonly assetFailureNotices: Counter;
  readonly assetUploadStates: Counter;
  readonly assetStaged: Counter;
  readonly assetUploaded: Counter;
  readonly assetDrained: Counter;
  readonly assetDrainFailures: Counter;
  readonly assetOwnerHolds: Counter;
  readonly assetOwedEnds: Counter;
  readonly assetStagedFiles: Gauge;
  readonly diskFullHolds: Counter;
  readonly stagingRecovered: Counter;
  readonly publicationExchangeFallbacks: Counter;
  readonly publicationLinkFallbacks: Counter;
}

const ASSET_EVENT_DESCRIPTIONS: Readonly<Record<AssetEventCounter, string>> = {
  materialized: 'Asset records written to the bound folder, from custody or a fetch',
  fetched: 'Asset bodies fetched from the cloud serve route',
  replaced: 'Asset records replaced in place with local bytes',
  trashed: 'Asset files moved to the daemon trash after a cloud delete',
  digest_mismatch: 'Fetched asset bodies whose digest matched neither the record nor its ETag',
  upload_recreated:
    'Uploads created again under the same name after the cloud ended or forgot the previous one',
  upload_discarded: 'Uploads discarded because the local file changed or vanished mid-upload',
  upload_digest_mismatch:
    'Completed uploads whose cloud digest differed from the digest of the parts the daemon sent',
};

let counters: DaemonCounters | null = null;

onTelemetryShutdown(() => {
  counters = null;
});

function daemonCounters(): DaemonCounters {
  if (counters === null) {
    const meter = daemonMeter();
    counters = {
      mergeOutcomes: meter.createCounter('ok.daemon.merge_outcomes_total', {
        description: 'Guarded-merge outcome envelope results, by outcome kind',
      }),
      echoHits: meter.createCounter('ok.daemon.echo_hits_total', {
        description: 'Watcher events recognized as the daemon’s own writes and suppressed',
      }),
      bindRefusals: meter.createCounter('ok.daemon.bind_refusals_total', {
        description: 'Room binds refused because the server does not know the document',
      }),
      notices: meter.createCounter('ok.daemon.notices_total', {
        description: 'Informational notices recorded to custody, by reason',
      }),
      recoveries: meter.createCounter('ok.daemon.recovery_replays_total', {
        description: 'Restart recoveries that replayed durable custody state',
      }),
      docStuck: meter.createCounter('ok.daemon.doc_stuck_total', {
        description: 'Documents that entered the stuck registry, by reason and owner',
      }),
      docUnstuck: meter.createCounter('ok.daemon.doc_unstuck_total', {
        description: 'Documents that left the stuck registry, by how they were resolved',
      }),
      repairs: meter.createCounter('ok.daemon.repair_total', {
        description: 'Repair runs, by scope and outcome',
      }),
      recoveryStarts: meter.createCounter('ok.daemon.recovery_starts_total', {
        description:
          'Charged document operation starts, by whether they open or continue a recovery episode',
      }),
      recoveryStops: meter.createCounter('ok.daemon.recovery_stops_total', {
        description: 'Recovery episodes that stopped admitting starts, by the limit reached',
      }),
      recoveryRearms: meter.createCounter('ok.daemon.recovery_rearms_total', {
        description: 'Recovery episodes reopened in place with a fresh budget, by cause',
      }),
      reachabilityTransitions: meter.createCounter('ok.daemon.reachability_transitions_total', {
        description: 'Cloud reachability flips, by the state flipped to',
      }),
      renameGuards: meter.createCounter('ok.daemon.rename_guard_total', {
        description: 'Disk renames refused before the network because source and target match',
      }),
      assetRouted: meter.createCounter('ok.daemon.asset.routed_total', {
        description:
          'Folder paths the lane router classified, by lane, outcome and extension bucket',
      }),
      assetEvents: Object.fromEntries(
        ASSET_EVENT_COUNTERS.map((name) => [
          name,
          meter.createCounter(`ok.daemon.asset.${name}_total`, {
            description: ASSET_EVENT_DESCRIPTIONS[name],
          }),
        ]),
      ) as Record<AssetEventCounter, Counter>,
      assetRenamed: meter.createCounter('ok.daemon.asset.renamed_total', {
        description: 'Asset renames applied, by the side that initiated them',
      }),
      assetTrashedBytes: meter.createCounter('ok.daemon.asset.trashed_bytes_total', {
        description: 'Bytes moved to the daemon trash by asset deletes',
      }),
      assetDiverged: meter.createCounter('ok.daemon.asset.diverged_total', {
        description: 'Asset writes that preserved divergent local bytes as a sibling, by cause',
      }),
      assetRefused: meter.createCounter('ok.daemon.asset.refused_total', {
        description: 'Asset holds opened, by reason',
      }),
      assetEchoHits: meter.createCounter('ok.daemon.asset.echo_hits_total', {
        description: 'Asset paths whose watcher touch observed the daemon’s own settlement',
      }),
      assetLinkFixes: meter.createCounter('ok.daemon.asset.link_fixes_total', {
        description:
          'Page links of a dropped file pointed at its final path, by what moved it and the outcome',
      }),
      assetFailureNotices: meter.createCounter('ok.daemon.asset.failure_notices_total', {
        description:
          'Failed-file notices raised when a path hold opens and resolved when it is released, by hold reason',
      }),
      assetUploadStates: meter.createCounter('ok.daemon.asset.upload_states_total', {
        description:
          'Per-file upload states the lane reported before create, by state and pause cause',
      }),
      assetStaged: meter.createCounter('ok.daemon.asset.staged_total', {
        description: 'Local files the lane opened a new upload for, by root kind',
      }),
      assetUploaded: meter.createCounter('ok.daemon.asset.uploaded_total', {
        description:
          'Asset files settled on the cloud as new uploads, by root kind and whether the cloud stored the bytes or already held them',
      }),
      assetDrained: meter.createCounter('ok.daemon.asset.drained_total', {
        description:
          'Staged files deleted once their cloud copy settled and their link records resolved, by whether the drain finished in one pass or was resumed',
      }),
      assetDrainFailures: meter.createCounter('ok.daemon.asset.drain_failures_total', {
        description:
          'Attempts to finish an interrupted drain whose staged file could not be removed, counted on each retry',
      }),
      assetOwnerHolds: meter.createCounter('ok.daemon.asset.owner_holds_total', {
        description:
          'Uploads held instead of continued or re-created because another account started them, by what found the mismatch and root kind',
      }),
      assetOwedEnds: meter.createCounter('ok.daemon.asset.owed_ends_total', {
        description:
          'Upload ends owed by an account that left: recorded when the cloud could not be told, then replayed or refused at that account’s next sign-in, by end mode',
      }),
      assetStagedFiles: meter.createGauge('ok.daemon.asset.staged_files', {
        description: 'Files in the staging folder when the launch sweep finished',
        unit: '{file}',
      }),
      diskFullHolds: meter.createCounter('ok.daemon.disk_full_holds_total', {
        description:
          'Folder-wide disk-full pauses armed when a write first ran out of space and released once every volume had room, by transition',
      }),
      stagingRecovered: meter.createCounter('ok.daemon.staging_copies_recovered_total', {
        description:
          'Staging copies an earlier run left in the bound folder, by whether the start removed them, left them as not its own, or could not recover them',
      }),
      publicationExchangeFallbacks: meter.createCounter(
        'ok.daemon.publication_exchange_fallbacks_total',
        {
          description:
            'Replacements of an existing page by the local projector that did not use the one-step exchange, by reason',
        },
      ),
      publicationLinkFallbacks: meter.createCounter('ok.daemon.publication_link_fallbacks_total', {
        description:
          'Replacements of an existing page by the local projector that fell back from a hard link and one rename to two steps, by reason',
      }),
    };
  }
  return counters;
}

export function countMergeOutcome(outcome: string): void {
  daemonCounters().mergeOutcomes.add(1, { outcome });
}

export function countEchoHits(count: number): void {
  if (count > 0) daemonCounters().echoHits.add(count);
}

export function countBindRefusal(): void {
  daemonCounters().bindRefusals.add(1);
}

export function countNotice(reason: CloudFolderNoticeReason): void {
  daemonCounters().notices.add(1, { reason });
}

export function countRecoveryReplay(): void {
  daemonCounters().recoveries.add(1);
}

export function countDocStuck(reason: StuckReason, owner: StuckOwner): void {
  daemonCounters().docStuck.add(1, { reason, owner });
}

export function countDocUnstuck(how: string): void {
  daemonCounters().docUnstuck.add(1, { how });
}

export function countRepair(scope: string, outcome: string): void {
  daemonCounters().repairs.add(1, { scope, outcome });
}

export function countRecoveryStart(kind: 'original' | 'recovery'): void {
  daemonCounters().recoveryStarts.add(1, { kind });
}

export function countRecoveryStop(limit: CloudFolderRecoveryStop): void {
  daemonCounters().recoveryStops.add(1, { limit });
}

export function countRecoveryRearm(cause: CloudFolderRecoveryRearmCause): void {
  daemonCounters().recoveryRearms.add(1, { cause });
}

export function countReachabilityTransition(to: string): void {
  daemonCounters().reachabilityTransitions.add(1, { to });
}

export function countRenameGuard(): void {
  daemonCounters().renameGuards.add(1);
}

export function countAssetRouted(lane: Lane, outcome: RouteOutcome, ext: RoutedExt): void {
  daemonCounters().assetRouted.add(1, { lane, outcome, ext });
}

export function countAssetEvent(name: AssetEventCounter): void {
  daemonCounters().assetEvents[name].add(1);
}

export function countAssetRenamed(direction: RenameDirection): void {
  daemonCounters().assetRenamed.add(1, { direction });
}

export function countAssetTrashedBytes(bytes: number): void {
  daemonCounters().assetTrashedBytes.add(bytes);
}

export function countAssetDiverged(cause: DivergenceCause): void {
  daemonCounters().assetDiverged.add(1, { cause });
}

export function countAssetRefused(reason: HoldReason, mode: SyncMode): void {
  daemonCounters().assetRefused.add(1, { reason, root: ASSET_ROOT_BY_MODE[mode] });
}

export function countAssetEchoHits(count: number): void {
  if (count > 0) daemonCounters().assetEchoHits.add(count);
}

export function countAssetLinkFix(
  trigger: LinkWorkTrigger,
  outcome: LinkFixOutcome,
  mode: SyncMode,
): void {
  daemonCounters().assetLinkFixes.add(1, { trigger, outcome, root: ASSET_ROOT_BY_MODE[mode] });
}

export function countFailureNotice(transition: FailureNoticeTransition, reason: HoldReason): void {
  daemonCounters().assetFailureNotices.add(1, { transition, reason });
}

export function countUploadState(status: UploadFileStatus): void {
  daemonCounters().assetUploadStates.add(
    1,
    status.kind === 'leg-paused'
      ? { state: status.kind, cause: status.cause }
      : { state: status.kind },
  );
}

export function countAssetStaged(mode: SyncMode): void {
  daemonCounters().assetStaged.add(1, { root: ASSET_ROOT_BY_MODE[mode] });
}

export function countAssetUploaded(mode: SyncMode, answer: UploadAnswer): void {
  daemonCounters().assetUploaded.add(1, { root: ASSET_ROOT_BY_MODE[mode], answer });
}

export function countAssetDrained(trigger: DrainTrigger): void {
  daemonCounters().assetDrained.add(1, { trigger });
}

export function countAssetDrainFailed(): void {
  daemonCounters().assetDrainFailures.add(1);
}

export function countOwnerHold(source: OwnerHoldSource, mode: SyncMode): void {
  daemonCounters().assetOwnerHolds.add(1, { source, root: ASSET_ROOT_BY_MODE[mode] });
}

export function countOwedEnd(transition: OwedEndTransition, end: UploadEndMode): void {
  daemonCounters().assetOwedEnds.add(1, { transition, end });
}

export function recordStagedFiles(count: number): void {
  daemonCounters().assetStagedFiles.record(count);
}

export function countDiskFullHold(transition: DiskFullHoldTransition): void {
  daemonCounters().diskFullHolds.add(1, { transition });
}

export function countStagingRecovered(outcome: StagingRecoveryOutcome, count: number): void {
  if (count > 0) daemonCounters().stagingRecovered.add(count, { outcome });
}

export function countPublicationExchangeFallback(reason: PublicationExchangeFallback): void {
  daemonCounters().publicationExchangeFallbacks.add(1, { reason });
}

export function countPublicationLinkFallback(reason: PublicationLinkFallback): void {
  daemonCounters().publicationLinkFallbacks.add(1, { reason });
}

export function recordUploadNudge(
  receivedAtMs: number,
  endedAtMs: number,
  outcome: UploadNudgeOutcome,
): void {
  trace
    .getTracer(DAEMON_SERVICE_NAME)
    .startSpan('daemon.asset.upload_nudge', {
      root: true,
      startTime: receivedAtMs,
      attributes: { 'asset.nudge.outcome': outcome },
    })
    .end(endedAtMs);
}

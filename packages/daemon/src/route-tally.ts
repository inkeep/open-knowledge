import { type HoldReason, type Lane, type PathFold, pathFold } from './asset-model.ts';
import { type RoutedPath, type RouteOutcome, routeOutcomeOf } from './lane.ts';
import { countAssetRouted, routedExtOf } from './telemetry.ts';

const OUTCOME_OF_HOLD = {
  'too-large': 'size',
  'name-clash': 'name',
  'name-refused': 'name',
  'reserved-path': 'floor',
} as const satisfies Partial<Record<HoldReason, RouteOutcome>>;

function holdOutcome(reason: HoldReason): RouteOutcome | undefined {
  return reason in OUTCOME_OF_HOLD
    ? OUTCOME_OF_HOLD[reason as keyof typeof OUTCOME_OF_HOLD]
    : undefined;
}

interface Decision {
  readonly lane: Lane;
  readonly outcome: RouteOutcome;
}

export class RouteTally {
  readonly #decided = new Map<PathFold, Decision>();
  readonly #onCloud: (fold: PathFold) => boolean;

  constructor(onCloud: (fold: PathFold) => boolean) {
    this.#onCloud = onCloud;
  }

  routed(routed: RoutedPath, listedOnCloud = false): void {
    if (routed.lane !== 'asset') {
      this.#decide(routed.relPath, routed.lane, routeOutcomeOf(routed));
      return;
    }
    const fold = pathFold(routed.relPath);
    if (this.#decided.get(fold)?.lane === 'asset') return;
    if (listedOnCloud || this.#onCloud(fold)) this.#decide(routed.relPath, 'asset', 'synced');
  }

  skipped(relPath: string, outcome: RouteOutcome): void {
    this.#decide(relPath, 'out-of-scope', outcome);
  }

  held(relPath: string, reason: HoldReason): void {
    const outcome = holdOutcome(reason);
    if (outcome !== undefined) this.#decide(relPath, 'asset', outcome);
  }

  unlinked(relPath: string): void {
    this.#decided.delete(pathFold(relPath));
  }

  unlinkedDir(relPath: string): void {
    const prefix = `${pathFold(relPath)}/`;
    for (const fold of this.#decided.keys()) {
      if (fold.startsWith(prefix)) this.#decided.delete(fold);
    }
  }

  reachedCloud(relPath: string): void {
    this.#decide(relPath, 'asset', 'synced');
  }

  #decide(relPath: string, lane: Lane, outcome: RouteOutcome): void {
    const fold = pathFold(relPath);
    const prior = this.#decided.get(fold);
    if (prior?.lane === lane && prior.outcome === outcome) return;
    this.#decided.set(fold, { lane, outcome });
    countAssetRouted(lane, outcome, routedExtOf(relPath));
  }
}

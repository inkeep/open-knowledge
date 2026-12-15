import { pathFold } from './asset-model.ts';
import type { ContentLane } from './outbound-plan.ts';
import type { ReviewSnapshot } from './review-snapshot.ts';

export interface RevertRemoval {
  readonly path: string;
  readonly lane: ContentLane;
  readonly digest: string;
  readonly added: boolean;
}

export interface RevertRestore {
  readonly path: string;
  readonly lane: ContentLane;
}

export interface RevertStep {
  readonly removals: readonly RevertRemoval[];
  readonly restores: readonly RevertRestore[];
}

export interface ReviewRevertPlan {
  readonly steps: readonly RevertStep[];
  readonly emptied: readonly string[];
}

export type ReviewRevertStop =
  | 'local-changed'
  | 'local-unreadable'
  | 'publication-pending'
  | 'held'
  | 'state-changed'
  | 'failed';

export type ReviewRevertOutcome =
  | { readonly kind: 'reverted' }
  | {
      readonly kind: 'refused';
      readonly reason: 'held' | 'busy' | 'stale';
      readonly holds: readonly string[];
    }
  | {
      readonly kind: 'stopped';
      readonly reason: ReviewRevertStop;
      readonly path: string;
      readonly changed: boolean;
      readonly inTrash: readonly string[];
    };

function parentsOf(path: string): string[] {
  const parents: string[] = [];
  for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1))
    parents.push(path.slice(0, slash));
  return parents;
}

export function planReviewRevert(snapshot: ReviewSnapshot): ReviewRevertPlan {
  const own = snapshot.operations.filter((op) => !op.derived && op.conflictId === null);
  const renamed = new Set(own.filter((op) => op.kind === 'rename').map((op) => op.entity));
  const removals = new Map<string, RevertRemoval>();
  const restores = new Map<string, RevertRestore>();
  const together = new Map<string, string>();
  const stepKey = (key: string): string => {
    const next = together.get(key);
    if (next === undefined) return key;
    const root = stepKey(next);
    together.set(key, root);
    return root;
  };
  for (const op of own) {
    const local = op.local;
    let removed: string | null = null;
    if (op.kind !== 'delete' && local !== null && local.presence.kind === 'present') {
      removed = local.path;
      const prior = removals.get(pathFold(removed));
      removals.set(pathFold(removed), {
        path: removed,
        lane: op.lane,
        digest: local.presence.digest,
        added: (prior?.added ?? true) && op.kind === 'create',
      });
    }
    const restored =
      op.kind === 'create'
        ? null
        : op.kind === 'update'
          ? renamed.has(op.entity)
            ? null
            : op.destinationPath
          : op.sourcePath;
    if (restored !== null) restores.set(pathFold(restored), { path: restored, lane: op.lane });
    if (removed === null || restored === null) continue;
    const from = stepKey(pathFold(removed));
    const to = stepKey(pathFold(restored));
    if (from !== to) together.set(to, from);
  }
  const steps = new Map<string, { removals: RevertRemoval[]; restores: RevertRestore[] }>();
  const stepOf = (path: string) => {
    const key = stepKey(pathFold(path));
    const step = steps.get(key) ?? { removals: [], restores: [] };
    steps.set(key, step);
    return step;
  };
  for (const removal of removals.values()) stepOf(removal.path).removals.push(removal);
  for (const restore of restores.values()) stepOf(restore.path).restores.push(restore);
  const kept = new Set<string>();
  for (const { path } of restores.values())
    for (const dir of parentsOf(path)) kept.add(pathFold(dir));
  const emptied = new Map<string, string>();
  for (const removal of removals.values()) {
    if (!removal.added) continue;
    for (const dir of parentsOf(removal.path))
      if (!kept.has(pathFold(dir))) emptied.set(pathFold(dir), dir);
  }
  return {
    steps: [...steps.values()],
    emptied: [...emptied.values()].sort((a, b) => b.length - a.length || (a < b ? -1 : 1)),
  };
}

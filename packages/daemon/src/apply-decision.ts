import type { ReconcileInput, ReconcileOutcome } from './guarded-merge.ts';

const SUBSTANTIAL_BASE_BYTES = 64;

const SUSPECT_SHRINK_RATIO = 0.25;

function substantiveLineCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

export function droppedOursLines(base: string, ours: string, result: string): string[] {
  const baseCounts = substantiveLineCounts(base);
  const resultCounts = substantiveLineCounts(result);
  const dropped: string[] = [];
  for (const [line, ourCount] of substantiveLineCounts(ours)) {
    const inserted = ourCount - (baseCounts.get(line) ?? 0);
    if (inserted <= 0) continue;
    if ((resultCounts.get(line) ?? 0) < inserted) dropped.push(line);
  }
  return dropped;
}

function trimmedLength(text: string): number {
  return text.trim().length;
}

function emptiedOrShrunk(from: string, to: string): boolean {
  if (trimmedLength(to) === 0) return trimmedLength(from) > 0;
  return to.length < from.length * SUSPECT_SHRINK_RATIO;
}

export function isSuspectEmptying(base: string, ours: string, result: string): boolean {
  if (trimmedLength(base) < SUBSTANTIAL_BASE_BYTES) return false;
  return emptiedOrShrunk(base, result) && !emptiedOrShrunk(base, ours);
}

export function isSuspectLocalEmptying(base: string, localRead: string): boolean {
  if (trimmedLength(base) < SUBSTANTIAL_BASE_BYTES) return false;
  return emptiedOrShrunk(base, localRead);
}

export type ConflictReason = 'block-conflict' | 'dropped-local-line' | 'suspect-emptying';

export interface ConflictRecord {
  readonly reason: ConflictReason;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export interface QuarantineStatus {
  readonly reason: string;
}

export type ApplyDecision =
  | { readonly kind: 'apply'; readonly newContent: string }
  | { readonly kind: 'conflict'; readonly record: ConflictRecord }
  | { readonly kind: 'quarantine'; readonly status: QuarantineStatus }
  | { readonly kind: 'noop' };

function conflictRecord(reason: ConflictReason, input: ReconcileInput): ConflictRecord {
  return { reason, base: input.base, ours: input.ours, theirs: input.theirs };
}

export function decideApply(input: ReconcileInput, outcome: ReconcileOutcome): ApplyDecision {
  switch (outcome.kind) {
    case 'noop':
      return { kind: 'noop' };
    case 'refused':
      return { kind: 'quarantine', status: { reason: outcome.reason } };
    case 'conflicts':
      return { kind: 'conflict', record: conflictRecord('block-conflict', input) };
    case 'clean':
    case 'merged': {
      if (droppedOursLines(input.base, input.ours, outcome.newContent).length > 0) {
        return { kind: 'conflict', record: conflictRecord('dropped-local-line', input) };
      }
      if (isSuspectEmptying(input.base, input.ours, outcome.newContent)) {
        return { kind: 'conflict', record: conflictRecord('suspect-emptying', input) };
      }
      return { kind: 'apply', newContent: outcome.newContent };
    }
    default:
      return assertNever(outcome);
  }
}

function assertNever(outcome: never): never {
  throw new TypeError(`unhandled merge outcome: ${JSON.stringify(outcome)}`);
}

export type LocalPushDecision =
  | { readonly kind: 'push'; readonly content: string }
  | { readonly kind: 'conflict'; readonly record: ConflictRecord };

export function decideLocalPush(base: string, localRead: string): LocalPushDecision {
  if (isSuspectLocalEmptying(base, localRead)) {
    return {
      kind: 'conflict',
      record: { reason: 'suspect-emptying', base, ours: localRead, theirs: base },
    };
  }
  return { kind: 'push', content: localRead };
}

import {
  APPLY_FAST_DIFF_MAX_BYTES,
  detectFmRegion,
  isEditableTextDocFile,
  isExcalidrawDocFile,
  isMermaidDocFile,
  isTextDocumentName,
  mergeFrontmatterKeepingBoth,
  mergeTextLines,
} from '@inkeep/openknowledge-core';
import {
  type ReconcileOutcome as FidelityOutcome,
  type KeptBlockPair,
  localDocExtensions,
  reconcile as reconcileWithFidelityCheck,
} from '@inkeep/openknowledge-server';
import {
  type BlockConflict,
  containsConflictMarkers,
  MAX_LCS_CELLS,
  type ReconcileInput,
  type ReconcileOutcome,
  reconcile,
  reconcileMarkdown,
  splitMarkdownBlocks,
} from '@inkeep/openknowledge-server/merge';
import { containsConflictBlock } from './conflict-block.ts';

export type { BlockConflict, ReconcileInput, ReconcileOutcome };

const REGIME_ESCALATION_FRACTION = 0.6;

export type ReconcileFn = (input: ReconcileInput) => ReconcileOutcome;

const LOOSE_MARKER_LINE_START = /^(?=<{7} |={7}$|>{7} |\|{7} )/gm;

const SHIELD_CANDIDATES: readonly string[] = Array.from({ length: 16 }, (_, index) =>
  String.fromCodePoint(0xf0000 + index),
);

const REFUSED_FOR_MARKERS: ReconcileOutcome = { kind: 'refused', reason: 'conflict-markers' };

type FidelityRefusal = Extract<FidelityOutcome, { kind: 'refused' }>;

export type EngineLessFileType = 'mermaid' | 'excalidraw' | 'text';

export interface KeepBothInput {
  readonly relPath: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export type KeepBothOutcome =
  | { readonly kind: 'noop' }
  | { readonly kind: 'clean'; readonly newContent: string }
  | {
      readonly kind: 'merged';
      readonly newContent: string;
      readonly kept: readonly KeptBlockPair[];
      readonly propertiesKeptAside: boolean;
    }
  | { readonly kind: 'kept-live'; readonly newContent: string; readonly refusal: FidelityRefusal }
  | { readonly kind: 'no-engine'; readonly newContent: string };

type BodyMerge =
  | { readonly kind: 'merged'; readonly text: string; readonly kept: readonly KeptBlockPair[] }
  | { readonly kind: 'refused'; readonly refusal: FidelityRefusal };

const MARKER_REFUSAL: FidelityRefusal = { kind: 'refused', reason: 'conflict-markers' };

const BODY_REFUSED_FOR_MARKERS: BodyMerge = { kind: 'refused', refusal: MARKER_REFUSAL };

export function mergeKeepingBoth(input: KeepBothInput): KeepBothOutcome {
  const { relPath, base, ours, theirs } = input;
  if (theirs === base) return { kind: 'noop' };
  if (ours === base || ours === theirs) return { kind: 'clean', newContent: theirs };
  if (engineLessFileType(relPath) !== undefined) return { kind: 'no-engine', newContent: ours };
  if (containsConflictBlock(theirs))
    return { kind: 'kept-live', newContent: ours, refusal: MARKER_REFUSAL };
  const baseRegion = detectFmRegion(base);
  const ourRegion = detectFmRegion(ours);
  const theirRegion = detectFmRegion(theirs);
  const properties = mergeFrontmatterKeepingBoth(
    baseRegion.fenced,
    ourRegion.fenced,
    theirRegion.fenced,
  );
  const body = mergeBodiesKeepingBoth({
    docName: relPath,
    base: baseRegion.body,
    ours: ourRegion.body,
    theirs: theirRegion.body,
  });
  if (body.kind === 'refused')
    return { kind: 'kept-live', newContent: ours, refusal: body.refusal };
  return {
    kind: 'merged',
    newContent: properties.fenced + withPropertiesAside(body.text, properties.keptAside),
    kept: body.kept,
    propertiesKeptAside: properties.keptAside !== '',
  };
}

function engineLessFileType(relPath: string): EngineLessFileType | undefined {
  if (isMermaidDocFile(relPath)) return 'mermaid';
  if (isExcalidrawDocFile(relPath)) return 'excalidraw';
  if (isEditableTextDocFile(relPath)) return 'text';
  return undefined;
}

function mergeBodiesKeepingBoth(input: ReconcileInput): BodyMerge {
  const { base, ours, theirs } = input;
  if (theirs === base || ours === theirs) return { kind: 'merged', text: ours, kept: [] };
  if (ours === base) return { kind: 'merged', text: theirs, kept: [] };
  return withMarkerLinesShielded(input, BODY_REFUSED_FOR_MARKERS, (shielded, unshield) =>
    bodyMergeOf(
      reconcileWithFidelityCheck(localDocExtensions, shielded, { withoutBase: 'combine' }),
      shielded.ours,
      unshield,
    ),
  );
}

function bodyMergeOf(
  outcome: FidelityOutcome,
  ours: string,
  unshield: (text: string) => string,
): BodyMerge {
  switch (outcome.kind) {
    case 'clean':
    case 'merged':
      return { kind: 'merged', text: unshield(outcome.newContent), kept: [] };
    case 'both-kept':
      return {
        kind: 'merged',
        text: unshield(outcome.newContent),
        kept: outcome.kept.map((pair) => ({
          ...pair,
          base: unshield(pair.base),
          ours: unshield(pair.ours),
          theirs: unshield(pair.theirs),
        })),
      };
    case 'refused':
      return { kind: 'refused', refusal: outcome };
    case 'noop':
      return { kind: 'merged', text: unshield(ours), kept: [] };
  }
}

function withPropertiesAside(body: string, aside: string): string {
  if (aside === '') return body;
  const lead = /^(?:\r?\n)*/.exec(body)?.[0] ?? '';
  const rest = body.slice(lead.length);
  const longestRun = Math.max(0, ...(aside.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const block = `${fence}yaml\n${aside.endsWith('\n') ? aside : `${aside}\n`}${fence}\n`;
  return rest === '' ? `${lead}${block}` : `${lead}${block}\n${rest}`;
}

function reconcileTextLines(input: ReconcileInput): ReconcileOutcome {
  const merge = mergeTextLines(input.base, input.ours, input.theirs, MAX_LCS_CELLS);
  switch (merge.kind) {
    case 'merged':
      return { kind: 'merged', newContent: merge.text, mergedBlocks: merge.lineCount };
    case 'over-budget':
      return regimeConflict(input);
    case 'conflicts':
      return {
        kind: 'conflicts',
        newContent: input.ours,
        conflicts: merge.conflicts.map((conflict) => ({
          blockIndex: conflict.baseLine,
          base: conflict.base,
          ours: conflict.ours,
          theirs: conflict.theirs,
        })),
      };
  }
}

export function mergesTextLines(relPath: string): boolean {
  return isTextDocumentName(relPath);
}

export function documentReconciler(relPath: string): ReconcileFn {
  return mergesTextLines(relPath) ? reconcileTextLines : reconcileMarkdown;
}

export function evaluateMerge(
  input: ReconcileInput,
  reconcileFn: ReconcileFn = reconcile,
): ReconcileOutcome {
  const { base, ours, theirs } = input;

  if (reconcileFn !== reconcileTextLines && containsConflictBlock(theirs)) {
    return REFUSED_FOR_MARKERS;
  }

  if (theirs === base) {
    return { kind: 'noop' };
  }

  if (ours === base) {
    return { kind: 'clean', newContent: theirs };
  }

  if (ours === theirs) {
    return { kind: 'clean', newContent: theirs };
  }

  if (reconcileFn === reconcileTextLines) return reconcileFn(input);

  const escalation = regimePreflight(input);
  if (escalation !== null) return escalation;

  return withMarkerLinesShielded(input, REFUSED_FOR_MARKERS, (shielded, unshield) =>
    unshieldOutcome(reconcileFn(shielded), unshield),
  );
}

function withMarkerLinesShielded<T>(
  input: ReconcileInput,
  refused: T,
  run: (input: ReconcileInput, unshield: (text: string) => string) => T,
): T {
  const sides = [input.base, input.ours, input.theirs];
  if (!sides.some(containsConflictMarkers)) return run(input, (text) => text);
  const shield = SHIELD_CANDIDATES.find((candidate) =>
    sides.every((side) => !side.includes(candidate)),
  );
  if (shield === undefined) return refused;
  const shielded: ReconcileInput = {
    ...input,
    base: shieldMarkerLines(input.base, shield),
    ours: shieldMarkerLines(input.ours, shield),
    theirs: shieldMarkerLines(input.theirs, shield),
  };
  if (containsConflictMarkers(shielded.theirs)) return refused;
  return run(shielded, (text) => text.split(shield).join(''));
}

function shieldMarkerLines(text: string, shield: string): string {
  return text.replace(LOOSE_MARKER_LINE_START, shield);
}

function unshieldOutcome(
  outcome: ReconcileOutcome,
  unshield: (text: string) => string,
): ReconcileOutcome {
  switch (outcome.kind) {
    case 'clean':
    case 'merged':
      return { ...outcome, newContent: unshield(outcome.newContent) };
    case 'conflicts':
      return {
        ...outcome,
        newContent: unshield(outcome.newContent),
        conflicts: outcome.conflicts.map((conflict) => ({
          ...conflict,
          base: unshield(conflict.base),
          ours: unshield(conflict.ours),
          theirs: unshield(conflict.theirs),
        })),
      };
    case 'refused':
    case 'noop':
      return outcome;
  }
}

function regimePreflight(input: ReconcileInput): ReconcileOutcome | null {
  const { base, ours, theirs } = input;

  const baseBlocks = splitMarkdownBlocks(base).length;
  const ourBlocks = splitMarkdownBlocks(ours).length;
  const theirBlocks = splitMarkdownBlocks(theirs).length;

  const worstGridCells = Math.max(
    (baseBlocks + 1) * (ourBlocks + 1),
    (baseBlocks + 1) * (theirBlocks + 1),
  );
  if (worstGridCells > MAX_LCS_CELLS * REGIME_ESCALATION_FRACTION) {
    return regimeConflict(input);
  }

  const projectedTargetSize = ours.length + theirs.length;
  if (projectedTargetSize > APPLY_FAST_DIFF_MAX_BYTES * REGIME_ESCALATION_FRACTION) {
    return regimeConflict(input);
  }

  return null;
}

function regimeConflict(input: ReconcileInput): ReconcileOutcome {
  const conflict: BlockConflict = {
    blockIndex: 0,
    base: input.base,
    ours: input.ours,
    theirs: input.theirs,
  };
  return { kind: 'conflicts', newContent: input.ours, conflicts: [conflict] };
}

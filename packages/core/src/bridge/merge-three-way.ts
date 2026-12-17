import DiffMatchPatch from 'diff-match-patch';
import {
  type AlignmentBudget,
  alignmentBudget,
  alignTokens,
  type TokenHunk,
} from './align-tokens.ts';
import { diff3Merge, mergeAligned } from './diff3-merge.ts';
import { substantiveLineCounts } from './growth-detect.ts';
import { fnv1aDigest } from './hash-util.ts';
import { checkSegments } from './segment-search.ts';

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = Number.POSITIVE_INFINITY;
dmp.Match_Threshold = 0.5;

export function mergeThreeWay(baseline: string, userText: string, agentText: string): string {
  const { merged, unplaced } = mergeThreeWayImpl(baseline, userText, agentText);
  assertContentPreservation(baseline, userText, agentText, merged);
  if (unplaced.length > 0) {
    throw new BridgeMergeContentLossError({
      baseline,
      userText,
      agentText,
      result: merged,
      lostSubstrings: unplaced,
      which: 'substring',
      side: 'user',
    });
  }
  return merged;
}

interface Merge {
  merged: string;
  unplaced: string[];
}

function mergeThreeWayImpl(baseline: string, userText: string, agentText: string): Merge {
  if (baseline === userText) return { merged: agentText, unplaced: [] };
  if (baseline === agentText) return { merged: userText, unplaced: [] };
  if (userText === agentText) return { merged: userText, unplaced: [] };

  const userLines = userText.split('\n');
  const baseLines = baseline.split('\n');
  const agentLines = agentText.split('\n');
  const regions = diff3Merge(userLines, baseLines, agentLines);

  const admit = characterAdmission();
  const budget = alignmentBudget(2 * baseline.length + userText.length + agentText.length);
  const stats = { tokenRegions: 0, incompatibleSpans: 0, units: 0 };
  const recordTokens = (units: number, incompatibleSpans: number) => {
    stats.tokenRegions++;
    stats.units += units;
    stats.incompatibleSpans += incompatibleSpans;
  };
  const parts: string[] = [];
  const unplaced: string[] = [];
  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    if ('ok' in region && region.ok) {
      parts.push(region.ok.join('\n'));
    } else if ('conflict' in region && region.conflict) {
      const { o, a, b } = region.conflict;
      const conflictBase = o.join('\n');
      const conflictUser = a.join('\n');
      const conflictAgent = b.join('\n');
      if (!conflictUser || !conflictAgent) {
        parts.push(conflictUser || conflictAgent);
        continue;
      }
      const subsuming = subsumingSide(o, a, b);
      const sharedInsertion = conflictBase === '' && (a[0] === b[0] || a.at(-1) === b.at(-1));
      const units = conflictBase.length + conflictUser.length + conflictAgent.length;
      if (subsuming) {
        parts.push(subsuming === 'user' ? conflictUser : conflictAgent);
      } else if (sharedInsertion || !admit(units)) {
        const local = resolveTokens(conflictBase, conflictUser, conflictAgent, budget);
        parts.push(local.text);
        if (!sharedInsertion || units > MAX_CHARACTER_UNITS) {
          recordTokens(units, local.incompatibleSpans);
        }
      } else {
        const conflict = mergeConflictRegion(conflictBase, conflictUser, conflictAgent);
        const mine = extractUniqueSegments(conflictBase, conflictUser);
        const theirs = extractUniqueSegments(conflictBase, conflictAgent);
        const kept = keepsBothEdits(conflict.merged, mine, theirs);
        const collapsed = o.length > 1 && (a.length === 1 || b.length === 1);
        if (!kept || (collapsed && !usesInputLines(conflict.merged, o, a, b))) {
          const local = resolveTokens(conflictBase, conflictUser, conflictAgent, budget);
          recordTokens(units, local.incompatibleSpans);
          const placed =
            conflict.unplaced.length === 0 ||
            (conflictBase.includes('\n') &&
              checkSegments(local.text, conflict.unplaced).outOfOrder === null);
          if (
            placed &&
            ((!kept && local.incompatibleSpans === 0) || usesInputLines(local.text, o, a, b)) &&
            keepsBothEdits(local.text, mine, theirs)
          ) {
            parts.push(local.text);
            continue;
          }
        }
        parts.push(conflict.merged);
        for (const segment of conflict.unplaced) unplaced.push(segment);
      }
    }
  }

  if (stats.tokenRegions) {
    console.warn(JSON.stringify({ event: 'bridge-merge-token-fallback', ...stats }));
  }
  return { merged: parts.join('\n'), unplaced };
}

function usesInputLines(text: string, base: string[], user: string[], agent: string[]) {
  const lines = new Set([...base, ...user, ...agent]);
  return text.split('\n').every((line) => lines.has(line));
}

function keepsBothEdits(text: string, mine: string[], theirs: string[]) {
  return (
    checkSegments(text, mine).outOfOrder === null && checkSegments(text, theirs).outOfOrder === null
  );
}

function sameLines(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((line, i) => line === y[i]);
}

function sharedEdges(
  user: readonly string[],
  agent: readonly string[],
): { lead: number; trail: number } {
  let lead = 0;
  while (lead < user.length && lead < agent.length && user[lead] === agent[lead]) lead++;
  const room = Math.min(user.length, agent.length) - lead;
  let trail = 0;
  while (trail < room && user[user.length - 1 - trail] === agent[agent.length - 1 - trail]) {
    trail++;
  }
  return { lead, trail };
}

function wordEdits(original: string[], changed: string[], budget: AlignmentBudget) {
  const edits: TokenHunk[] = [];
  for (const hunk of alignTokens(original, changed, budget)) {
    const prior = edits.at(-1);
    if (
      prior &&
      hunk.baseStart === prior.baseEnd + 1 &&
      isWhitespaceOnly(original[prior.baseEnd])
    ) {
      edits[edits.length - 1] = {
        baseStart: prior.baseStart,
        sideStart: prior.sideStart,
        baseEnd: hunk.baseEnd,
        sideEnd: hunk.sideEnd,
      };
    } else edits.push(hunk);
  }
  return edits;
}

function resolveTokens(base: string, user: string, agent: string, budget: AlignmentBudget) {
  const o = wordsAndSpacing(base);
  const aTokens = wordsAndSpacing(user);
  const bTokens = wordsAndSpacing(agent);
  const regions = mergeAligned(
    aTokens,
    o,
    bTokens,
    wordEdits(o, aTokens, budget),
    wordEdits(o, bTokens, budget),
    'compose',
  );
  const pieces: string[] = [];
  let incompatibleSpans = 0;
  for (const { ok, conflict } of regions) {
    if (ok) {
      for (const token of ok) pieces.push(token);
      continue;
    }
    const ours = conflict.a.join('');
    const theirs = conflict.b.join('');
    if (!ours || !theirs) {
      if (!isSubsequence(ours ? conflict.a : conflict.b, conflict.o)) pieces.push(ours || theirs);
      continue;
    }
    if (ours.includes('\n') !== theirs.includes('\n')) {
      const first = ours.includes('\n') ? conflict.a : conflict.b;
      const joined = first === conflict.a ? conflict.b : conflict.a;
      const { trail } = sharedEdges(first, conflict.o);
      const { lead } = sharedEdges(joined, conflict.o);
      if (lead > 0 && trail > 0 && lead + trail === conflict.o.length) {
        pieces.push(first.slice(0, -trail).join(''), joined.slice(lead).join(''));
        continue;
      }
    }
    if (base && ours.startsWith('\n') && !theirs.startsWith('\n')) {
      pieces.push(theirs, ours);
      incompatibleSpans++;
      continue;
    }
    if (base && (ours.endsWith('\n') || theirs.startsWith('\n'))) {
      pieces.push(ours, theirs);
      incompatibleSpans++;
      continue;
    }
    const a = ours.split('\n');
    const b = theirs.split('\n');
    const { lead, trail } = sharedEdges(a, b);
    pieces.push(
      a
        .slice(0, a.length - trail)
        .concat(b.slice(lead))
        .join('\n'),
    );
    incompatibleSpans++;
  }
  return { text: pieces.join(''), incompatibleSpans };
}

function isSubsequence(kept: readonly string[], base: readonly string[]) {
  let at = 0;
  for (const token of base) if (at < kept.length && kept[at] === token) at++;
  return at === kept.length;
}

function subsumingSide(
  base: readonly string[],
  user: readonly string[],
  agent: readonly string[],
): 'user' | 'agent' | null {
  const { lead, trail } = sharedEdges(user, agent);
  if (sameLines(agent.slice(lead, agent.length - trail), base)) return 'user';
  if (sameLines(user.slice(lead, user.length - trail), base)) return 'agent';
  return null;
}

export type BridgeMergeContentLossSide = 'user' | 'agent';

export type BridgeMergeContentLossWhich = BridgeMergeContentLossInfo['which'];

export type BridgeMergeContentLossInfo = {
  baseline: string;
  userText: string;
  agentText: string;
  result: string;
  lostSubstrings: string[];
  side: BridgeMergeContentLossSide;
} & ({ which: 'substring' | 'order' | 'growth' } | { which: 'page-limit'; candidateBytes: number });

interface RedactedLostSubstring {
  len: number;
  digest: string;
}

export interface BridgeMergeContentLossLogPayload {
  event: 'bridge-merge-content-loss';
  which: BridgeMergeContentLossWhich;
  side: BridgeMergeContentLossSide;
  baselineLen: number;
  userTextLen: number;
  agentTextLen: number;
  resultLen: number;
  candidateBytes?: number;
  lostSubstrings: RedactedLostSubstring[] | string[];
  redacted: boolean;
}

function redactLostSubstrings(lost: string[]): RedactedLostSubstring[] {
  return lost.map((s) => ({ len: s.length, digest: fnv1aDigest(s) }));
}

export class BridgeMergeContentLossError extends Error {
  readonly info: BridgeMergeContentLossInfo;

  constructor(info: BridgeMergeContentLossInfo) {
    const preview = info.lostSubstrings
      .map((s) => JSON.stringify(s.length > 80 ? `${s.slice(0, 77)}...` : s))
      .join(', ');
    super(`Bridge merge content loss (which=${info.which}, side=${info.side}): ${preview}`);
    this.name = 'BridgeMergeContentLossError';
    this.info = info;
  }

  toLog(opts?: { verbose?: boolean }): BridgeMergeContentLossLogPayload {
    const verbose = opts?.verbose === true;
    return {
      event: 'bridge-merge-content-loss',
      which: this.info.which,
      ...(this.info.which === 'page-limit' && { candidateBytes: this.info.candidateBytes }),
      side: this.info.side,
      baselineLen: this.info.baseline.length,
      userTextLen: this.info.userText.length,
      agentTextLen: this.info.agentText.length,
      resultLen: this.info.result.length,
      lostSubstrings: verbose
        ? this.info.lostSubstrings
        : redactLostSubstrings(this.info.lostSubstrings),
      redacted: !verbose,
    };
  }
}

const CHARACTER_CREDITS = 2 ** 23;
const MAX_CHARACTER_UNITS = 1536;

function characterAdmission() {
  let remaining = CHARACTER_CREDITS;
  return (units: number) => {
    const cost = Math.max(32, units) ** 2;
    if (units > MAX_CHARACTER_UNITS || cost > remaining) return false;
    remaining -= cost;
    return true;
  };
}

function wordsAndSpacing(text: string): string[] {
  return (
    text.match(
      /\s+|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Hangul}\p{M}\d_]+|\S/gu,
    ) ?? []
  );
}

function* insertedRuns(
  base: string,
  derived: string,
  tokenize: (text: string) => string[],
  admit = characterAdmission(),
  budget?: AlignmentBudget,
) {
  if (base === derived || !derived) return;
  if (admit(base.length + derived.length)) {
    const diffs = dmp.diff_main(base, derived);
    dmp.diff_cleanupSemantic(diffs);
    let start = 0;
    for (const [op, text] of diffs) {
      if (op === DiffMatchPatch.DIFF_INSERT) yield { start, text };
      if (op !== DiffMatchPatch.DIFF_DELETE) start += text.length;
    }
    return;
  }
  const before = tokenize(base);
  const after = tokenize(derived);
  let cursor = 0;
  let start = 0;
  for (const { sideStart, sideEnd } of alignTokens(before, after, budget)) {
    if (sideStart === sideEnd) continue;
    while (cursor < sideStart) start += after[cursor++].length;
    yield { start, text: after.slice(sideStart, sideEnd).join('') };
  }
}

function extractUniqueSegments(
  base: string,
  derived: string,
  budget = alignmentBudget(base.length + derived.length),
): string[] {
  if (base === derived) return [];
  const units = base.length + derived.length;
  const admit = characterAdmission();
  const out: string[] = [];
  const collect = (before: string, after: string) => {
    for (const { text } of insertedRuns(before, after, wordsAndSpacing, admit, budget)) {
      for (const line of segmentsOf(text)) out.push(line);
    }
  };
  if (units <= MAX_CHARACTER_UNITS) {
    collect(base, derived);
    return out;
  }
  const original = base.split('\n');
  const changed = derived.split('\n');
  for (const { baseStart, baseEnd, sideStart, sideEnd } of alignTokens(original, changed, budget)) {
    if (sideStart === sideEnd) continue;
    if (baseStart === baseEnd) {
      for (let i = sideStart; i < sideEnd; i++) {
        const line = changed[i].trim();
        if (line) out.push(line);
      }
    } else {
      collect(
        original.slice(baseStart, baseEnd).join('\n'),
        changed.slice(sideStart, sideEnd).join('\n'),
      );
    }
  }
  return out;
}

function segmentsOf(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function hasRepeatedLine(counts: ReadonlyMap<string, number>): boolean {
  for (const count of counts.values()) {
    if (count >= 2) return true;
  }
  return false;
}

export function assertContentPreservation(
  baseline: string,
  userText: string,
  agentText: string,
  result: string,
): void {
  const budget = alignmentBudget(baseline.length + Math.max(userText.length, agentText.length));
  const user = checkSegments(result, extractUniqueSegments(baseline, userText, budget));
  const agent = checkSegments(result, extractUniqueSegments(baseline, agentText, budget));
  for (const side of ['user', 'agent'] as const) {
    const { missing } = side === 'user' ? user : agent;
    if (missing.length) {
      throw new BridgeMergeContentLossError({
        baseline,
        userText,
        agentText,
        result,
        lostSubstrings: missing,
        which: 'substring',
        side,
      });
    }
  }
  for (const side of ['user', 'agent'] as const) {
    const { outOfOrder } = side === 'user' ? user : agent;
    if (outOfOrder !== null) {
      throw new BridgeMergeContentLossError({
        baseline,
        userText,
        agentText,
        result,
        lostSubstrings: [outOfOrder],
        which: 'order',
        side,
      });
    }
  }

  const resultCounts = substantiveLineCounts(result);
  if (!hasRepeatedLine(resultCounts)) return;
  const baselineCounts = substantiveLineCounts(baseline);
  const userCounts = substantiveLineCounts(userText);
  const agentCounts = substantiveLineCounts(agentText);
  for (const [line, count] of resultCounts) {
    if (count < 2) continue;
    const maxInput = Math.max(
      baselineCounts.get(line) ?? 0,
      userCounts.get(line) ?? 0,
      agentCounts.get(line) ?? 0,
    );
    if (count > maxInput) {
      throw new BridgeMergeContentLossError({
        baseline,
        userText,
        agentText,
        result,
        lostSubstrings: [line],
        which: 'growth',
        side: 'user',
      });
    }
  }
}

export function findDroppedContent(candidate: string, baseline: string, applied: string): string[] {
  return checkSegments(applied, extractUniqueSegments(baseline, candidate)).missing;
}

function withoutWhitespace(text: string): { chars: string; offsets: number[] } {
  let chars = '';
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) continue;
    chars += text[i];
    offsets.push(i);
  }
  return { chars, offsets };
}

export function findDroppedSourceContentInRange(
  canonical: string,
  source: string,
  range: { start: number; end: number },
  replacement: string,
): string[] {
  const stripped = withoutWhitespace(source);
  const runs = insertedRuns(withoutWhitespace(canonical).chars, stripped.chars, (text) =>
    Array.from(text),
  );
  const dropped: string[] = [];
  for (const { start, text } of runs) {
    let from = 0;
    while (from < text.length && stripped.offsets[start + from] < range.start) from++;
    let to = from;
    while (to < text.length && stripped.offsets[start + to] < range.end) to++;
    if (from < to) dropped.push(text.slice(from, to));
  }
  return checkSegments(withoutWhitespace(replacement).chars, dropped).missing;
}

function mergeConflictRegion(base: string, user: string, agent: string): Merge {
  const userDiffs = dmp.diff_main(base, user, true);
  if (userDiffs.length > 2) {
    dmp.diff_cleanupSemantic(userDiffs);
    dmp.diff_cleanupEfficiency(userDiffs);
  }
  const patches = dmp.patch_make(base, userDiffs);
  const [applied, flags] = dmp.patch_apply(patches, agent);
  if (flags.every(Boolean)) return { merged: applied, unplaced: [] };

  const placement = placeDroppedInsertions(base, user, agent, userDiffs, patches, flags, applied);
  console.warn(
    JSON.stringify({
      event: 'bridge-merge-patch-drop',
      applied: flags.filter(Boolean).length,
      total: flags.length,
      regionSize: agent.length,
      placedInsertions: placement.placed,
      unplacedInsertions: placement.unplaced.length,
      unplacedBy: placement.unplacedBy,
    }),
  );
  return { merged: placement.merged, unplaced: placement.unplaced.flatMap(segmentsOf) };
}

type Patches = ReturnType<typeof dmp.patch_make>;

function droppedInsertions(patches: Patches, flags: boolean[], texts: string[]): boolean[] | null {
  const split = dmp.patch_deepCopy(patches);
  dmp.patch_addPadding(split);
  dmp.patch_splitMax(split);
  if (split.length !== flags.length) return null;
  const inserts = (split as unknown as DiffMatchPatch.patch_obj[]).flatMap(({ diffs }, index) =>
    diffs
      .filter(([op]) => op === DiffMatchPatch.DIFF_INSERT)
      .map(([, text]) => ({ text, dropped: flags[index] === false })),
  );
  if (inserts.length !== texts.length || inserts.some(({ text }, i) => text !== texts[i])) {
    return null;
  }
  return inserts.map(({ dropped }) => dropped);
}

interface InsertionCluster {
  deletes: boolean;
  inserts: Array<{ at: number; userAt: number; text: string }>;
}

function userEditClusters(diffs: DiffMatchPatch.Diff[]): InsertionCluster[] {
  const clusters: InsertionCluster[] = [];
  let current: InsertionCluster | null = null;
  let baseIndex = 0;
  let userIndex = 0;
  for (const [op, text] of diffs) {
    if (op === DiffMatchPatch.DIFF_EQUAL) {
      if (text.length >= dmp.Patch_Margin * 2) current = null;
      baseIndex += text.length;
      userIndex += text.length;
      continue;
    }
    if (current === null) {
      current = { deletes: false, inserts: [] };
      clusters.push(current);
    }
    if (op === DiffMatchPatch.DIFF_DELETE) {
      current.deletes = true;
      baseIndex += text.length;
    } else {
      current.inserts.push({ at: baseIndex, userAt: userIndex, text });
      userIndex += text.length;
    }
  }
  return clusters;
}

function baseRangesRemoved(diffs: DiffMatchPatch.Diff[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let baseIndex = 0;
  for (const [op, text] of diffs) {
    if (op === DiffMatchPatch.DIFF_INSERT) continue;
    if (op === DiffMatchPatch.DIFF_DELETE) ranges.push([baseIndex, baseIndex + text.length]);
    baseIndex += text.length;
  }
  return ranges;
}

function rangesInserted(diffs: DiffMatchPatch.Diff[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  for (const [op, text] of diffs) {
    if (op === DiffMatchPatch.DIFF_DELETE) continue;
    if (op === DiffMatchPatch.DIFF_INSERT) ranges.push([index, index + text.length]);
    index += text.length;
  }
  return ranges;
}

function keptPosition(diffs: DiffMatchPatch.Diff[], at: number): number {
  let baseIndex = 0;
  let index = 0;
  for (const [op, text] of diffs) {
    if (op !== DiffMatchPatch.DIFF_INSERT && at < baseIndex + text.length) {
      return op === DiffMatchPatch.DIFF_EQUAL ? index + at - baseIndex : -1;
    }
    if (op !== DiffMatchPatch.DIFF_INSERT) baseIndex += text.length;
    if (op !== DiffMatchPatch.DIFF_DELETE) index += text.length;
  }
  return -1;
}

function spanBetweenKept(diffs: DiffMatchPatch.Diff[], at: number): [number, number] {
  let baseIndex = 0;
  let index = 0;
  let start = 0;
  for (const [op, text] of diffs) {
    if (op === DiffMatchPatch.DIFF_INSERT) {
      index += text.length;
      continue;
    }
    if (op === DiffMatchPatch.DIFF_DELETE) {
      baseIndex += text.length;
      continue;
    }
    if (baseIndex >= at) return [start, index];
    if (baseIndex + text.length > at) return [index + at - baseIndex, index + at - baseIndex];
    baseIndex += text.length;
    index += text.length;
    start = index;
  }
  return [start, index];
}

function appliedPositions(
  base: string,
  applied: string,
  keptDiffs: DiffMatchPatch.Diff[],
  at: number,
  text: string,
): number[] {
  const [start, end] = spanBetweenKept(keptDiffs, at);
  const positions = occurrences(applied, text, Math.max(0, start - text.length), end + text.length);
  let before = at - 1;
  while (before >= 0 && /\s/.test(base[before])) before--;
  let after = at;
  while (after < base.length && /\s/.test(base[after])) after++;
  const keptBefore = before < 0 ? -1 : keptPosition(keptDiffs, before);
  const keptAfter = after >= base.length ? applied.length : keptPosition(keptDiffs, after);
  if ((before >= 0 && keptBefore < 0) || keptAfter < 0) return positions;
  return [...new Set([...positions, ...occurrences(applied, text, keptBefore + 1, keptAfter)])];
}

function occurrences(text: string, sought: string, from: number, to: number): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(sought, from); at >= 0 && at + sought.length <= to; ) {
    found.push(at);
    at = text.indexOf(sought, at + 1);
  }
  return found;
}

const WORD_CONTEXT = 64;

let wordSegmenter: Intl.Segmenter | undefined;

function segmentWords(text: string): Intl.Segments {
  wordSegmenter ??= new Intl.Segmenter('en', { granularity: 'word' });
  return wordSegmenter.segment(text);
}

type Word = string | null | undefined;

function rendered(text: string): string {
  return text.replace(/[*~`]/g, '');
}

function wordsOf(text: string): string[] {
  return [...segmentWords(rendered(text))]
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment);
}

function wordAcross(before: string, after: string, atStart: boolean, atEnd: boolean): Word {
  const head = rendered(!atStart && /^[\uDC00-\uDFFF]/.test(before) ? before.slice(1) : before);
  const tail = rendered(!atEnd && /[\uD800-\uDBFF]$/.test(after) ? after.slice(0, -1) : after);
  const window = head + tail;
  for (const { segment, index, isWordLike } of segmentWords(window)) {
    const end = index + segment.length;
    if (end <= head.length) continue;
    if (index >= head.length || !isWordLike) return null;
    return (index === 0 && !atStart) || (end === window.length && !atEnd) ? undefined : segment;
  }
  return null;
}

interface PlacedWords {
  leading: Word;
  trailing: Word;
  opened: Word;
}

function placedWords(host: string, at: number, replacedLength: number, text: string): PlacedWords {
  const resume = at + replacedLength;
  const before = host.slice(Math.max(0, at - WORD_CONTEXT), at);
  const after = host.slice(resume, resume + WORD_CONTEXT);
  const atStart = at <= WORD_CONTEXT;
  const atEnd = resume + WORD_CONTEXT >= host.length;
  return {
    leading: wordAcross(
      before,
      (text + after).slice(0, WORD_CONTEXT),
      atStart,
      text.length + host.length - resume <= WORD_CONTEXT,
    ),
    trailing: wordAcross(
      (before + text).slice(-WORD_CONTEXT),
      after,
      at + text.length <= WORD_CONTEXT,
      atEnd,
    ),
    opened: wordAcross(before, after, atStart, atEnd),
  };
}

function sameWord(intended: Word, placed: Word): boolean {
  return intended !== undefined && intended === placed;
}

function isSpaceOrEdge(character: string | undefined): boolean {
  return character === undefined || /\s/.test(character);
}

function isWhitespaceOnly(text: string): boolean {
  return text.trim().length === 0;
}

function keepsWordEdges(
  base: string,
  user: string,
  { at: baseAt, userAt, text }: { at: number; userAt: number; text: string },
  host: string,
  at: number,
  replacedLength: number,
): boolean {
  const intended = placedWords(user, userAt, text.length, text);
  const placed = placedWords(host, at, replacedLength, text);
  return (
    sameWord(intended.leading, placed.leading) &&
    sameWord(intended.trailing, placed.trailing) &&
    (placed.opened === null || sameWord(placedWords(base, baseAt, 0, '').opened, placed.opened)) &&
    (!isWhitespaceOnly(text) ||
      (isSpaceOrEdge(user[userAt - 1]) === isSpaceOrEdge(host[at - 1]) &&
        isSpaceOrEdge(user[userAt + text.length]) === isSpaceOrEdge(host[at + replacedLength])))
  );
}

function heldAt(
  merged: string,
  at: number,
  inserted: string,
  otherSideInserted: Array<[number, number]>,
): boolean {
  const heldFrom = (start: number) =>
    start >= 0 &&
    merged.startsWith(inserted, start) &&
    otherSideInserted.some(([from, to]) => from <= start && start + inserted.length <= to);
  return heldFrom(at) || heldFrom(at - inserted.length);
}

interface UnplacedBy {
  unaligned: number;
  misplacedRegion: number;
  replacement: number;
  removedText: number;
  wordEdge: number;
}

interface Placement {
  merged: string;
  placed: number;
  unplaced: string[];
  unplacedBy: UnplacedBy;
}

function placeDroppedInsertions(
  base: string,
  user: string,
  agent: string,
  userDiffs: DiffMatchPatch.Diff[],
  patches: Patches,
  flags: boolean[],
  applied: string,
): Placement {
  const insertions = userEditClusters(userDiffs).flatMap(({ deletes, inserts }) =>
    inserts.map((insertion) => ({ ...insertion, replaces: deletes })),
  );
  const unplacedBy: UnplacedBy = {
    unaligned: 0,
    misplacedRegion: 0,
    replacement: 0,
    removedText: 0,
    wordEdge: 0,
  };
  const dropped = droppedInsertions(
    patches,
    flags,
    insertions.map(({ text }) => text),
  );
  if (dropped === null) {
    const unplaced = insertions.map(({ text }) => text).filter((text) => !isWhitespaceOnly(text));
    unplacedBy.unaligned = unplaced.length;
    return { merged: applied, placed: 0, unplaced, unplacedBy };
  }

  const appliedDiffs = dmp.diff_main(base, applied);
  const keptDiffs = appliedDiffs.map(([op, text]): DiffMatchPatch.Diff => [op, text]);
  dmp.diff_cleanupEfficiency(keptDiffs);
  dmp.diff_cleanupSemantic(appliedDiffs);
  const removed = baseRangesRemoved(appliedDiffs);
  const otherSideInserted = rangesInserted(appliedDiffs);
  const inputWords = new Set([base, user, agent].flatMap(wordsOf));
  const misplaced =
    !applied.isWellFormed() ||
    wordsOf(applied).some((word) => !inputWords.has(word)) ||
    insertions.some(
      (insertion, i) =>
        !dropped[i] &&
        !appliedPositions(base, applied, keptDiffs, insertion.at, insertion.text).some((position) =>
          keepsWordEdges(base, user, insertion, applied, position, insertion.text.length),
        ),
    );

  const placements: Array<{ at: number; text: string }> = [];
  const unplaced: string[] = [];
  insertions.forEach((insertion, i) => {
    const { at, text, replaces } = insertion;
    if (!dropped[i] || (isWhitespaceOnly(text) && text.includes('\n'))) return;
    const mappedAt = dmp.diff_xIndex(appliedDiffs, at);
    if (heldAt(applied, mappedAt, text, otherSideInserted)) return;
    const cause: keyof UnplacedBy | null = misplaced
      ? 'misplacedRegion'
      : replaces
        ? 'replacement'
        : removed.some(([start, end]) => start < at && at < end)
          ? 'removedText'
          : keepsWordEdges(base, user, insertion, applied, mappedAt, 0)
            ? null
            : 'wordEdge';
    if (cause === null) {
      placements.push({ at: mappedAt, text });
    } else if (!isWhitespaceOnly(text)) {
      unplacedBy[cause]++;
      unplaced.push(text);
    }
  });

  let merged = applied;
  for (const { at, text } of placements.toReversed()) {
    merged = merged.slice(0, at) + text + merged.slice(at);
  }
  return { merged, placed: placements.length, unplaced, unplacedBy };
}

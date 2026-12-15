import DiffMatchPatch from 'diff-match-patch';
import { diff3Merge } from './diff3-merge.ts';
import { substantiveLineCounts } from './growth-detect.ts';
import { fnv1aDigest } from './hash-util.ts';

const dmp = new DiffMatchPatch();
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
      const subsuming = conflictUser !== '' && conflictAgent !== '' ? subsumingSide(o, a, b) : null;
      if (subsuming === 'user') {
        parts.push(conflictUser);
      } else if (subsuming === 'agent') {
        parts.push(conflictAgent);
      } else {
        const conflict = mergeConflictRegion(conflictBase, conflictUser, conflictAgent);
        parts.push(conflict.merged);
        unplaced.push(...conflict.unplaced);
      }
    }
  }

  return { merged: parts.join('\n'), unplaced };
}

function sameLines(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((line, i) => line === y[i]);
}

function sharedEdgeLines(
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

function subsumingSide(
  base: readonly string[],
  user: readonly string[],
  agent: readonly string[],
): 'user' | 'agent' | null {
  const { lead, trail } = sharedEdgeLines(user, agent);
  if (sameLines(agent.slice(lead, agent.length - trail), base)) return 'user';
  if (sameLines(user.slice(lead, user.length - trail), base)) return 'agent';
  return null;
}

export type BridgeMergeContentLossSide = 'user' | 'agent';

export type BridgeMergeContentLossWhich = 'substring' | 'order' | 'growth';

export interface BridgeMergeContentLossInfo {
  baseline: string;
  userText: string;
  agentText: string;
  result: string;
  lostSubstrings: string[];
  which: BridgeMergeContentLossWhich;
  side: BridgeMergeContentLossSide;
}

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

function extractUniqueSegments(base: string, derived: string): string[] {
  if (base === derived) return [];
  const diffs = dmp.diff_main(base, derived);
  dmp.diff_cleanupSemantic(diffs);
  const out: string[] = [];
  for (const [op, data] of diffs) {
    if (op !== 1) continue;
    out.push(...segmentsOf(data));
  }
  return out;
}

function segmentsOf(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function findReorderedSegment(result: string, segments: string[]): string | null {
  let cursor = 0;
  for (const seg of segments) {
    const idx = result.indexOf(seg, cursor);
    if (idx < 0) {
      const earlierIdx = result.indexOf(seg);
      if (earlierIdx < 0) continue;
      return seg;
    }
    cursor = idx + seg.length;
  }
  return null;
}

export function assertContentPreservation(
  baseline: string,
  userText: string,
  agentText: string,
  result: string,
): void {
  const userSegments = extractUniqueSegments(baseline, userText);
  const agentSegments = extractUniqueSegments(baseline, agentText);

  const userMissing = userSegments.filter((s) => !result.includes(s));
  if (userMissing.length > 0) {
    throw new BridgeMergeContentLossError({
      baseline,
      userText,
      agentText,
      result,
      lostSubstrings: userMissing,
      which: 'substring',
      side: 'user',
    });
  }
  const agentMissing = agentSegments.filter((s) => !result.includes(s));
  if (agentMissing.length > 0) {
    throw new BridgeMergeContentLossError({
      baseline,
      userText,
      agentText,
      result,
      lostSubstrings: agentMissing,
      which: 'substring',
      side: 'agent',
    });
  }

  const userReordered = findReorderedSegment(result, userSegments);
  if (userReordered !== null) {
    throw new BridgeMergeContentLossError({
      baseline,
      userText,
      agentText,
      result,
      lostSubstrings: [userReordered],
      which: 'order',
      side: 'user',
    });
  }
  const agentReordered = findReorderedSegment(result, agentSegments);
  if (agentReordered !== null) {
    throw new BridgeMergeContentLossError({
      baseline,
      userText,
      agentText,
      result,
      lostSubstrings: [agentReordered],
      which: 'order',
      side: 'agent',
    });
  }

  const baselineCounts = substantiveLineCounts(baseline);
  const userCounts = substantiveLineCounts(userText);
  const agentCounts = substantiveLineCounts(agentText);
  for (const [line, count] of substantiveLineCounts(result)) {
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
  const atRisk = extractUniqueSegments(baseline, candidate);
  if (atRisk.length === 0) return [];
  return atRisk.filter((seg) => !applied.includes(seg));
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
  const diffs = dmp.diff_main(withoutWhitespace(canonical).chars, stripped.chars);
  dmp.diff_cleanupSemantic(diffs);
  const replacementChars = withoutWhitespace(replacement).chars;
  const dropped: string[] = [];
  let cursor = 0;
  for (const [op, data] of diffs) {
    if (op === -1) continue;
    if (op === 1) {
      let run = '';
      for (let i = 0; i < data.length; i++) {
        const offset = stripped.offsets[cursor + i];
        if (offset >= range.start && offset < range.end) {
          run += data[i];
        } else if (run !== '') {
          dropped.push(run);
          run = '';
        }
      }
      if (run !== '') dropped.push(run);
    }
    cursor += data.length;
  }
  return dropped.filter((run) => !replacementChars.includes(run));
}

function mergeConflictRegion(base: string, user: string, agent: string): Merge {
  if (user === '') return { merged: agent, unplaced: [] };
  if (agent === '') return { merged: user, unplaced: [] };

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

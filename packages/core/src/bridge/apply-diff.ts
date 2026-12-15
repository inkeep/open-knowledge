import { diffWordsWithSpace } from 'diff';
import type * as Y from 'yjs';
import { type DiffChange, diffLinesFast } from './diff-lines.ts';

export type TextEdits = Pick<Y.Text, 'insert' | 'delete'>;

export const APPLY_FAST_DIFF_MAX_BYTES = 256 * 1024;

const NEWLINE = 10;

export function applyIncrementalDiff(ytext: TextEdits, currentText: string, newText: string): void {
  if (currentText === newText) return;
  applyLineHunks(ytext, diffLinesFast(currentText, newText));
}

export function applyFastDiff(ytext: TextEdits, currentText: string, newText: string): void {
  applyDiff(ytext, currentText, newText, replaceKeepingCommonEdges);
}

export function applySourceEdits(ytext: TextEdits, before: string, after: string): void {
  applyDiff(ytext, before, after, replaceInlineEdits);
}

function applyDiff(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  replace: typeof replaceKeepingCommonEdges,
): void {
  if (currentText === newText) return;
  if (
    currentText.length > APPLY_FAST_DIFF_MAX_BYTES ||
    newText.length > APPLY_FAST_DIFF_MAX_BYTES
  ) {
    applyByPrefixSuffixMiddleReplace(ytext, currentText, newText, replace);
    return;
  }
  applyLineHunks(ytext, diffLinesFast(currentText, newText), replace);
}

function replaceInlineEdits(ytext: TextEdits, offset: number, before: string, after: string): void {
  const endsInBreak = before.endsWith('\n') && after.endsWith('\n');
  const oldLine = endsInBreak ? before.slice(0, -1) : before;
  const newLine = endsInBreak ? after.slice(0, -1) : after;
  if (!oldLine.includes('\n') && !newLine.includes('\n')) {
    const changes = diffWordsWithSpace(oldLine, newLine, {
      maxEditLength: Math.ceil(1_000_000 / Math.max(1, oldLine.length + newLine.length)),
    });
    if (changes !== undefined) {
      let oldStart = 0;
      let newStart = 0;
      let oldPos = 0;
      let newPos = 0;
      const applyThrough = (oldEnd: number, newEnd: number) => {
        if (oldEnd !== oldStart || newEnd !== newStart) {
          replaceKeepingCommonEdges(
            ytext,
            offset + newStart,
            before.slice(oldStart, oldEnd),
            after.slice(newStart, newEnd),
          );
        }
      };
      for (const change of changes) {
        if (!change.added && !change.removed && /[\p{L}\p{N}\p{S}]/u.test(change.value)) {
          applyThrough(oldPos, newPos);
          oldStart = oldPos + change.value.length;
          newStart = newPos + change.value.length;
        }
        if (!change.added) oldPos += change.value.length;
        if (!change.removed) newPos += change.value.length;
      }
      applyThrough(before.length, after.length);
      return;
    }
  }
  replaceKeepingCommonEdges(ytext, offset, before, after);
}

function applyLineHunks(
  ytext: TextEdits,
  changes: readonly DiffChange[],
  replace = replaceKeepingCommonEdges,
): void {
  let offset = 0;
  for (let i = 0; i < changes.length; i++) {
    const change = changes[i];
    const next = changes[i + 1];
    if (change.removed && next?.added) {
      replace(ytext, offset, change.value, next.value);
      offset += next.value.length;
      i++;
    } else if (change.removed) {
      ytext.delete(offset, change.value.length);
    } else if (change.added) {
      ytext.insert(offset, change.value);
      offset += change.value.length;
    } else {
      offset += change.value.length;
    }
  }
}

function applyByPrefixSuffixMiddleReplace(
  ytext: TextEdits,
  currentText: string,
  newText: string,
  replace: typeof replaceKeepingCommonEdges,
): void {
  let prefixLen = 0;
  const minLen = Math.min(currentText.length, newText.length);
  while (
    prefixLen < minLen &&
    currentText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)
  ) {
    prefixLen++;
  }
  if (prefixLen > 0) {
    prefixLen = currentText.lastIndexOf('\n', prefixLen - 1) + 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    currentText.charCodeAt(currentText.length - 1 - suffixLen) ===
      newText.charCodeAt(newText.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  if (suffixLen > 0) {
    const curStart = currentText.length - suffixLen;
    const newStart = newText.length - suffixLen;
    const curAligned = curStart === 0 || currentText.charCodeAt(curStart - 1) === 10;
    const newAligned = newStart === 0 || newText.charCodeAt(newStart - 1) === 10;
    if (!(curAligned && newAligned)) {
      const firstNewline = currentText.indexOf('\n', curStart);
      suffixLen = firstNewline === -1 ? 0 : currentText.length - (firstNewline + 1);
    }
  }

  replace(
    ytext,
    prefixLen,
    currentText.slice(prefixLen, currentText.length - suffixLen),
    newText.slice(prefixLen, newText.length - suffixLen),
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function replaceKeepingCommonEdges(
  ytext: TextEdits,
  offset: number,
  removed: string,
  added: string,
): void {
  const shared = Math.min(removed.length, added.length);
  let prefixLen = 0;
  while (prefixLen < shared && removed.charCodeAt(prefixLen) === added.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  if (prefixLen > 0 && isHighSurrogate(removed.charCodeAt(prefixLen - 1))) prefixLen--;

  let suffixLen = 0;
  while (
    suffixLen < shared - prefixLen &&
    removed.charCodeAt(removed.length - 1 - suffixLen) ===
      added.charCodeAt(added.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  if (suffixLen > 0 && isLowSurrogate(removed.charCodeAt(removed.length - suffixLen))) suffixLen--;

  const deleteEnd = removed.length - suffixLen;
  const anchorsMidLine =
    deleteEnd > 0 &&
    removed.charCodeAt(deleteEnd - 1) !== NEWLINE &&
    removed.lastIndexOf('\n', deleteEnd - 1) < prefixLen;
  if (!anchorsMidLine) {
    prefixLen = 0;
    suffixLen = 0;
  }

  const deleteLen = removed.length - prefixLen - suffixLen;
  const insertStr = added.slice(prefixLen, added.length - suffixLen);
  const middleStart = offset + prefixLen;
  if (prefixLen > 0) {
    if (insertStr.length > 0) ytext.insert(middleStart, insertStr);
    if (deleteLen > 0) ytext.delete(middleStart + insertStr.length, deleteLen);
    return;
  }
  if (deleteLen > 0) ytext.delete(middleStart, deleteLen);
  if (insertStr.length > 0) ytext.insert(middleStart, insertStr);
}

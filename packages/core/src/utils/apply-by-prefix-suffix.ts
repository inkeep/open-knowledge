import type * as Y from 'yjs';

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function applyByPrefixSuffix(ytext: Y.Text, currentText: string, newText: string): void {
  if (currentText === newText) return;

  let prefixLen = 0;
  const minLen = Math.min(currentText.length, newText.length);
  while (prefixLen < minLen && currentText[prefixLen] === newText[prefixLen]) prefixLen++;
  if (
    prefixLen > 0 &&
    isHighSurrogate(currentText.charCodeAt(prefixLen - 1)) &&
    (isLowSurrogate(currentText.charCodeAt(prefixLen)) ||
      isLowSurrogate(newText.charCodeAt(prefixLen)))
  ) {
    prefixLen--;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    currentText[currentText.length - 1 - suffixLen] === newText[newText.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }
  const currentSuffixStart = currentText.length - suffixLen;
  const newSuffixStart = newText.length - suffixLen;
  if (
    suffixLen > 0 &&
    ((currentSuffixStart > 0 &&
      isHighSurrogate(currentText.charCodeAt(currentSuffixStart - 1)) &&
      isLowSurrogate(currentText.charCodeAt(currentSuffixStart))) ||
      (newSuffixStart > 0 &&
        isHighSurrogate(newText.charCodeAt(newSuffixStart - 1)) &&
        isLowSurrogate(newText.charCodeAt(newSuffixStart))))
  ) {
    suffixLen--;
  }

  const deleteLen = currentText.length - prefixLen - suffixLen;
  const insertStr = newText.slice(prefixLen, newText.length - suffixLen);
  if (deleteLen > 0) ytext.delete(prefixLen, deleteLen);
  if (insertStr.length > 0) ytext.insert(prefixLen, insertStr);
}

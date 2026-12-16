import { decodeInlineWhitespaceNumericCharRefRun } from './whitespace-char-ref.ts';

export function isValidSourceLiteralRaw(sourceRaw: unknown, visibleText: unknown): boolean {
  if (typeof sourceRaw !== 'string' || typeof visibleText !== 'string') return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this is exactly the set we are rejecting.
  if (/[\x00-\x1F\x7F]/.test(sourceRaw)) return false;
  const normalizedRaw = sourceRaw.replaceAll(' ', ' ');
  const normalizedVisible = visibleText.replaceAll(' ', ' ');
  if (normalizedRaw === normalizedVisible) return true;
  if (stripMarkdownBackslashEscapes(normalizedRaw) === normalizedVisible) return true;
  return decodeInlineWhitespaceNumericCharRefRun(sourceRaw) === visibleText;
}

function stripMarkdownBackslashEscapes(s: string): string {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

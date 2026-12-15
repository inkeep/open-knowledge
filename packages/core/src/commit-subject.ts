import { graphemePrefix } from './utils/grapheme-clip.ts';

export function formatRenameSubject(oldName: string, newName: string): string {
  return `rename: ${oldName} -> ${newName}`;
}

export const COMMIT_SUBJECT_MAX_LEN = 72;

const SUBJECT_LINE_BREAK_RE = /[\r\n\v\f\u0085\u2028\u2029]/g;

function stripLineBreaks(s: string): string {
  return s.replace(SUBJECT_LINE_BREAK_RE, ' ');
}

export function composeCommitSubject(base: string, summaries: readonly string[]): string {
  const safeBase = stripLineBreaks(base);
  if (summaries.length === 0) return safeBase;
  if (summaries.length >= 2) return `${safeBase} (${summaries.length} edits)`;
  const [rawSummary] = summaries;
  if (rawSummary === undefined) return safeBase;
  const summary = stripLineBreaks(rawSummary);
  const full = `${safeBase} — ${summary}`;
  if (full.length <= COMMIT_SUBJECT_MAX_LEN) return full;
  const prefix = `${safeBase} — `;
  const budget = COMMIT_SUBJECT_MAX_LEN - prefix.length - 1;
  if (budget <= 0) return graphemePrefix(full, COMMIT_SUBJECT_MAX_LEN);
  return `${prefix}${graphemePrefix(summary, budget)}…`;
}

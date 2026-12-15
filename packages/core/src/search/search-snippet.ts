import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { markdownToPlainText } from '../markdown/plain-text.ts';

export const SEARCH_EXCERPT_BEFORE = 160;
export const SEARCH_EXCERPT_LENGTH = 480;
const CONTEXT_BEFORE = 80;
const CONTEXT_AFTER = 120;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function searchSnippetTerm(query: string): string | undefined {
  // oxlint-disable-next-line ok/no-document-name-guess -- a search snippet highlights the query term, which drops an extension typed into it
  const normalized = query
    .trim()
    .replace(/\.(?:md|mdx)$/i, '')
    .toLowerCase();
  if (!normalized) return undefined;
  return normalized.match(/[\p{L}\p{N}_]+/u)?.[0] ?? normalized;
}

export function searchSnippet(markdown: string, term: string | undefined): string | undefined {
  if (term === undefined) return undefined;
  const lower = markdown.toLowerCase();
  if (!lower.includes(term)) return undefined;
  const bodyFrom = stripFrontmatter(markdown).frontmatter.length;
  const at = lower.indexOf(term, bodyFrom);
  const start = at < 0 ? bodyFrom : Math.max(bodyFrom, at - SEARCH_EXCERPT_BEFORE);
  return searchSnippetFromExcerpt(markdown.slice(start, start + SEARCH_EXCERPT_LENGTH), term);
}

export function searchSnippetFromExcerpt(
  excerpt: string,
  term: string | undefined,
): string | undefined {
  const text = markdownToPlainText(excerpt);
  return (term === undefined ? undefined : snippetWindow(text, term)) ?? snippetLead(text);
}

function snippetWindow(text: string, term: string): string | undefined {
  const index = text.toLowerCase().indexOf(term);
  if (index < 0) return undefined;
  const start = Math.max(0, index - CONTEXT_BEFORE);
  const end = Math.min(text.length, index + term.length + CONTEXT_AFTER);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return readable(`${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`);
}

function snippetLead(text: string): string | undefined {
  const lead = text.replace(/\s+/g, ' ').trim();
  if (!lead) return undefined;
  const end = Math.min(lead.length, CONTEXT_BEFORE + CONTEXT_AFTER);
  return readable(`${lead.slice(0, end)}${end < lead.length ? '…' : ''}`);
}

function readable(snippet: string): string {
  return snippet.replace(LONE_SURROGATE, '�');
}

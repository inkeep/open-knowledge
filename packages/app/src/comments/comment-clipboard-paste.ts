import { isUserMentionId } from '@inkeep/openknowledge-core/comments-api';
import type { JSONContent } from '@tiptap/core';

const MARKED_MENTION_SELECTOR =
  '[data-user-mention][data-user-id], .ok-user-mention[data-user-id], [data-comment-person]';
const EDITOR_MENTION_SELECTOR = '[data-user-id], [data-comment-person]';
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'META', 'TITLE', 'TEMPLATE']);
const BLOCKS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

type Segment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'break' }
  | { readonly kind: 'person'; readonly userId: string; readonly name: string };

function mentionUserId(element: Element, selector: string): string | null {
  return element.matches(selector)
    ? (element.getAttribute('data-user-id') ?? element.getAttribute('data-comment-person'))
    : null;
}

function collectSegments(
  root: Node,
  segments: Segment[],
  preformatted: boolean,
  selector: string,
): void {
  const pushBreak = () => {
    const last = segments.at(-1);
    if (last !== undefined && last.kind !== 'break') segments.push({ kind: 'break' });
  };
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      const raw = child.textContent ?? '';
      const text = preformatted ? raw : raw.replace(/\s+/g, ' ');
      if (text) segments.push({ kind: 'text', text });
      continue;
    }
    if (!(child instanceof Element) || SKIPPED.has(child.tagName)) continue;
    if (child.tagName === 'BR') {
      segments.push({ kind: 'break' });
      continue;
    }
    const userId = mentionUserId(child, selector);
    if (userId) {
      segments.push({ kind: 'person', userId, name: child.textContent?.trim() ?? '' });
      continue;
    }
    const block = BLOCKS.has(child.tagName);
    if (block) pushBreak();
    collectSegments(child, segments, preformatted || child.tagName === 'PRE', selector);
    if (block) pushBreak();
    else if (child.tagName === 'TD' || child.tagName === 'TH')
      segments.push({ kind: 'text', text: ' ' });
  }
}

function normalizeLines(segments: readonly Segment[]): Segment[] {
  const lines: Segment[][] = [[]];
  for (const segment of segments) {
    if (segment.kind === 'break') lines.push([]);
    else lines.at(-1)?.push(segment);
  }
  const trimmed = lines.map((line) => {
    const out = [...line];
    const first = out[0];
    if (first?.kind === 'text') out[0] = { kind: 'text', text: first.text.trimStart() };
    const lastIndex = out.length - 1;
    const last = out[lastIndex];
    if (last?.kind === 'text') out[lastIndex] = { kind: 'text', text: last.text.trimEnd() };
    return out.filter((segment) => segment.kind !== 'text' || segment.text !== '');
  });
  const nonEmpty = trimmed.filter((line) => line.length > 0);
  return nonEmpty.flatMap((line, index): Segment[] =>
    index === 0 ? line : [{ kind: 'break' }, ...line],
  );
}

export function commentContentFromClipboardHtml(
  html: string,
  mentionableNames: ReadonlyMap<string, string> | null,
): JSONContent[] | null {
  if (!html) return null;
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  const selector = body.querySelector('[data-pm-slice]')
    ? EDITOR_MENTION_SELECTOR
    : MARKED_MENTION_SELECTOR;
  if (!body.querySelector(selector)) return null;
  const collected: Segment[] = [];
  collectSegments(body, collected, false, selector);
  const segments = normalizeLines(collected);

  return contentFromSegments(segments, mentionableNames);
}

function contentFromSegments(
  segments: readonly Segment[],
  mentionableNames: ReadonlyMap<string, string> | null,
): JSONContent[] {
  const content: JSONContent[] = [];
  for (const segment of segments) {
    if (segment.kind === 'break') {
      content.push({ type: 'hardBreak' });
      continue;
    }
    if (segment.kind === 'text') {
      content.push({ type: 'text', text: segment.text });
      continue;
    }
    const memberName = mentionableNames?.get(segment.userId);
    const name = memberName ?? segment.name;
    if (!name) continue;
    content.push(
      memberName === undefined
        ? { type: 'text', text: name }
        : {
            type: 'text',
            text: name,
            marks: [{ type: 'commentPerson', attrs: { userId: segment.userId } }],
          },
    );
  }
  return content;
}

const USER_TOKEN = /(\\)?<@([^>\s]{1,64})>/g;

function plainTextSegments(text: string): Segment[] {
  return text
    .split('\n')
    .flatMap((line, index): Segment[] => [
      ...(index > 0 ? [{ kind: 'break' } as const] : []),
      ...(line ? [{ kind: 'text', text: line } as const] : []),
    ]);
}

export function commentContentFromPlainText(
  plain: string,
  mentionableNames: ReadonlyMap<string, string> | null,
): JSONContent[] | null {
  if (!mentionableNames || !plain.includes('<@')) return null;
  const segments: Segment[] = [];
  let cursor = 0;
  let converted = false;
  for (const match of plain.matchAll(USER_TOKEN)) {
    const [token, escaped, userId] = match;
    const name = escaped || !isUserMentionId(userId) ? undefined : mentionableNames.get(userId);
    if (name === undefined) continue;
    segments.push(...plainTextSegments(plain.slice(cursor, match.index)));
    segments.push({ kind: 'person', userId, name });
    cursor = match.index + token.length;
    converted = true;
  }
  if (!converted) return null;
  segments.push(...plainTextSegments(plain.slice(cursor)));
  return contentFromSegments(segments, mentionableNames);
}

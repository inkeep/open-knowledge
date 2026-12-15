import { toString as mdastText } from 'mdast-util-to-string';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { stripMdExt } from '../constants/cc1.ts';
import { isUserMentionId } from '../markdown/user-mention-id.ts';
import { remarkWikiLink } from '../markdown/wiki-link-micromark.ts';
import { buildAbsoluteMarkdownHref } from '../utils/link-targets.ts';
import { resolveInternalHref } from '../utils/resolve-internal-href.ts';
import { isAgentMentionId } from './agent-mention-id.ts';

interface PersonTokenMention {
  readonly userId: string;
  readonly start: number;
  readonly end: number;
}

export type CommentTokenMention =
  | PersonTokenMention
  | {
      readonly kind: 'agent';
      readonly agentId: string;
      readonly start: number;
      readonly end: number;
    }
  | {
      readonly kind: 'file';
      readonly target: string;
      readonly alias?: string | null;
      readonly anchor?: string | null;
      readonly extension?: '.md' | '.mdx';
      readonly start: number;
      readonly end: number;
    };

export type CommentTokenPart =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'file';
      readonly text: string;
      readonly target: string;
      readonly alias: string | null;
      readonly anchor: string | null;
      readonly extension: '.md' | '.mdx';
    }
  | { readonly kind: 'mention'; readonly text: string; readonly userId: string }
  | { readonly kind: 'agent'; readonly text: string; readonly agentId: string };

export function commentMentionToken(userId: string): string {
  if (!isUserMentionId(userId)) throw new Error('Invalid comment user ID');
  return `<@${userId}>`;
}

export function commentAgentMentionToken(agentId: string): string {
  if (!isAgentMentionId(agentId)) throw new Error('Invalid comment agent ID');
  return `<@a:${agentId}>`;
}

function mentionTokenPart(text: string): CommentTokenPart | null {
  const token = text.slice(2, -1);
  if (isUserMentionId(token)) {
    return { kind: 'mention', text, userId: token };
  }
  if (token.startsWith('a:')) {
    const agentId = token.slice(2);
    return isAgentMentionId(agentId) ? { kind: 'agent', text, agentId } : null;
  }
  return null;
}

export function parseCommentTokens(
  body: string,
  options?: { readonly includeCodeMentions?: boolean },
): CommentTokenPart[] | null {
  const { files, codeRanges } = commentMarkup(body);
  const parts: CommentTokenPart[] = [];
  let cursor = 0;
  let plain = '';
  while (cursor < body.length) {
    const code = codeRanges.find((range) => range.start === cursor);
    if (code) {
      if (!options?.includeCodeMentions) {
        plain += body.slice(cursor, code.end);
      } else {
        if (plain) parts.push({ kind: 'text', text: plain });
        parts.push(...codeMentionParts(body, code.start, code.end));
        plain = '';
      }
      cursor = code.end;
      continue;
    }
    const file = files.find((file) => file.start === cursor);
    if (file) {
      if (plain) parts.push({ kind: 'text', text: plain });
      parts.push({
        kind: 'file',
        text: body.slice(file.start, file.end),
        target: file.target,
        alias: file.alias,
        anchor: file.anchor,
        extension: file.extension,
      });
      plain = '';
      cursor = file.end;
      continue;
    }
    if (body[cursor] === '\\') {
      let end = cursor;
      while (body[end] === '\\') end += 1;
      if (body.startsWith('<@', end) || body.startsWith('[[', end)) {
        plain += '\\'.repeat(Math.floor((end - cursor) / 2));
        if ((end - cursor) % 2 === 1) {
          plain += body.slice(end, end + 2);
          cursor = end + 2;
          continue;
        }
        cursor = end;
        continue;
      }
      plain += body.slice(cursor, end);
      cursor = end;
      continue;
    }
    if (body.startsWith('<@', cursor)) {
      const end = body.indexOf('>', cursor + 2);
      if (end < 0) return null;
      const mention = mentionTokenPart(body.slice(cursor, end + 1));
      if (mention === null) return null;
      if (plain) parts.push({ kind: 'text', text: plain });
      parts.push(mention);
      plain = '';
      cursor = end + 1;
      continue;
    }
    plain += body[cursor];
    cursor += 1;
  }
  if (plain) parts.push({ kind: 'text', text: plain });
  return parts;
}

export function escapeCommentTokenText(text: string): string {
  const { codeRanges } = commentMarkup(text);
  let escaped = '';
  let cursor = 0;
  for (const range of codeRanges) {
    if (range.end <= cursor) continue;
    escaped += escapeCommentTokenRange(text.slice(cursor, range.start));
    escaped += text.slice(range.start, range.end);
    cursor = range.end;
  }
  return escaped + escapeCommentTokenRange(text.slice(cursor));
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function normalizeCommentAnchor(anchor: string): string {
  return anchor.replace(LONE_SURROGATE, '\uFFFD');
}

function decodeCommentAnchor(anchor: string | null): string | null {
  if (anchor === null) return null;
  try {
    return normalizeCommentAnchor(decodeURIComponent(anchor));
  } catch {
    return normalizeCommentAnchor(anchor);
  }
}

function encodeCommentAnchor(anchor: string): string {
  return encodeURIComponent(normalizeCommentAnchor(anchor)).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function escapeCommentTokenRange(text: string): string {
  return text.replace(
    /(\\*)(<@|\[\[)/g,
    (_, slashes: string, marker: string) => `${'\\'.repeat(slashes.length * 2 + 1)}${marker}`,
  );
}

function codeMentionParts(body: string, start: number, end: number): CommentTokenPart[] {
  const parts: CommentTokenPart[] = [];
  let cursor = start;
  let plain = '';
  while (cursor < end) {
    const marker = body.indexOf('<@', cursor);
    if (marker < 0 || marker >= end) break;
    plain += body.slice(cursor, marker);
    const close = body.indexOf('>', marker + 2);
    if (close < 0 || close >= end) {
      plain += body.slice(marker, marker + 2);
      cursor = marker + 2;
      continue;
    }
    const tokenText = body.slice(marker, close + 1);
    const mention = mentionTokenPart(tokenText);
    if (!mention) {
      plain += body.slice(marker, marker + 2);
      cursor = marker + 2;
      continue;
    }
    if (plain) parts.push({ kind: 'text', text: plain });
    parts.push(mention);
    plain = '';
    cursor = close + 1;
  }
  plain += body.slice(cursor, end);
  if (plain) parts.push({ kind: 'text', text: plain });
  return parts;
}

export function serializeCommentDraft(
  body: string,
  mentions: readonly CommentTokenMention[],
): string {
  let cursor = 0;
  let result = '';
  const { codeRanges } = commentMarkup(body);
  function escapeRange(start: number, end: number): string {
    let escaped = '';
    let offset = start;
    for (const range of codeRanges) {
      if (range.end <= offset || range.start >= end) continue;
      const codeStart = Math.max(offset, range.start);
      escaped += escapeCommentTokenRange(body.slice(offset, codeStart));
      const codeEnd = Math.min(end, range.end);
      escaped += body.slice(codeStart, codeEnd);
      offset = codeEnd;
    }
    return escaped + escapeCommentTokenRange(body.slice(offset, end));
  }
  for (const mention of [...mentions].sort((a, b) => a.start - b.start)) {
    if (
      !Number.isInteger(mention.start) ||
      !Number.isInteger(mention.end) ||
      mention.start < cursor ||
      mention.end > body.length ||
      mention.end <= mention.start
    )
      throw new Error('Invalid comment mention range');
    result += escapeRange(cursor, mention.start).replace(/\\+$/, (slashes) =>
      '\\'.repeat(slashes.length * 2),
    );
    result +=
      'userId' in mention
        ? commentMentionToken(mention.userId)
        : mention.kind === 'agent'
          ? commentAgentMentionToken(mention.agentId)
          : commentFileToken(
              mention.target,
              body.slice(mention.start, mention.end),
              mention.anchor,
              mention.extension,
            );
    cursor = mention.end;
  }
  return result + escapeRange(cursor, body.length);
}

const fileProcessor = unified().use(remarkParse).use(remarkWikiLink);

function markdownDestinationRange(
  body: string,
  end: number,
  labelEnd: number,
): { start: number; end: number } | null {
  const opening = body.indexOf('](', labelEnd);
  if (opening < 0 || opening >= end) return null;
  let cursor = opening + 2;
  while (cursor < end && /\s/.test(body[cursor] ?? '')) cursor += 1;
  if (body[cursor] === '<') {
    const destinationStart = cursor + 1;
    for (cursor = destinationStart; cursor < end; cursor += 1) {
      if (body[cursor] === '\\') {
        cursor += 1;
        continue;
      }
      if (body[cursor] === '>') return { start: destinationStart, end: cursor };
    }
    return null;
  }
  const destinationStart = cursor;
  let nested = 0;
  for (; cursor < end; cursor += 1) {
    const character = body[cursor];
    if (character === '\\') {
      cursor += 1;
      continue;
    }
    if (character === '(') nested += 1;
    else if (character === ')') {
      if (nested === 0) break;
      nested -= 1;
    } else if (nested === 0 && /\s/.test(character ?? '')) break;
  }
  return cursor > destinationStart ? { start: destinationStart, end: cursor } : null;
}

function commentMarkup(body: string) {
  const files: {
    sourceTarget: string;
    start: number;
    end: number;
    target: string;
    alias: string | null;
    anchor: string | null;
    extension: '.md' | '.mdx';
    format: 'wiki' | 'markdown';
    destination?: { start: number; end: number };
  }[] = [];
  const tree = fileProcessor.parse(body);
  const codeRanges: { start: number; end: number }[] = [];
  visit(tree, (node) => {
    if (node.type !== 'code' && node.type !== 'inlineCode') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined) codeRanges.push({ start, end });
  });
  visit(tree, 'wikiLink', (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start !== undefined && end !== undefined)
      files.push({
        sourceTarget: node.data.sourceTarget ?? node.data.target,
        start,
        end,
        target: node.data.target,
        alias: node.data.alias,
        anchor: node.data.anchor,
        extension: node.data.target.endsWith('.mdx') ? '.mdx' : '.md',
        format: 'wiki',
      });
  });
  visit(tree, 'link', (node) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    const resolved = resolveInternalHref(node.url, '');
    if (start === undefined || end === undefined || !resolved) return;
    const destination = markdownDestinationRange(
      body,
      end,
      node.children.at(-1)?.position?.end.offset ?? start + 1,
    );
    if (!destination) return;
    const extension = /\.mdx(?:#|$)/i.test(node.url) ? '.mdx' : '.md';
    files.push({
      sourceTarget: node.url,
      start,
      end,
      target: resolved.docName,
      alias: mdastText(node),
      anchor: decodeCommentAnchor(resolved.anchor),
      extension,
      format: 'markdown',
      destination,
    });
  });
  files.sort((a, b) => a.start - b.start);
  return { files, codeRanges };
}

export function commentFileToken(
  target: string,
  alias?: string | null,
  anchor?: string | null,
  extension: '.md' | '.mdx' = '.md',
): string {
  const docName = stripMdExt(target);
  const suffix = target.endsWith('.mdx') ? '.mdx' : extension;
  const normalizedAnchor = anchor ? normalizeCommentAnchor(anchor) : null;
  const label = (alias || docName.split('/').at(-1) || docName).replace(/([\\[\]*_&<>`])/g, '\\$1');
  const href = `${buildAbsoluteMarkdownHref(docName, suffix)}${normalizedAnchor ? `#${encodeCommentAnchor(normalizedAnchor)}` : ''}`;
  const token = `[${label}](${href})`;
  const { files } = commentMarkup(token);
  if (
    files.length !== 1 ||
    files[0]?.target !== docName ||
    files[0]?.alias !== (alias || docName.split('/').at(-1) || docName) ||
    files[0]?.anchor !== normalizedAnchor
  )
    throw new Error('Invalid comment file target');
  return token;
}

export function rewriteCommentFileLinks(
  body: string,
  renames: ReadonlyMap<string, string>,
): string {
  let result = body;
  for (const file of commentMarkup(body).files.reverse()) {
    const target = renames.get(file.target);
    if (target === undefined) continue;
    if (file.format === 'markdown') {
      const destination = file.destination;
      if (!destination) continue;
      const original = body.slice(destination.start, destination.end);
      const fragmentAt = original.indexOf('#');
      const fragment = fragmentAt < 0 ? '' : original.slice(fragmentAt);
      const href = `${buildAbsoluteMarkdownHref(stripMdExt(target), file.extension)}${fragment}`;
      result = `${result.slice(0, destination.start)}${href}${result.slice(destination.end)}`;
      continue;
    }
    const original = body.slice(file.start, file.end);
    const suffix = original.slice(2 + file.sourceTarget.length);
    result = `${result.slice(0, file.start)}[[${target}${suffix}${result.slice(file.end)}`;
  }
  return result;
}

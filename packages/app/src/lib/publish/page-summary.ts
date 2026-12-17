import { bindFrontmatterDoc, type FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import { isUserMentionId } from '@inkeep/openknowledge-core/comments-api';
import { restoreParserDocument } from '@inkeep/openknowledge-core/markdown/parser-reservations';
import {
  holdsWikiLabel,
  isRawHtmlBlock,
  plainComponentChildren,
  rawComponentChildren,
  withoutHtmlTags,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import type { Editor, JSONContent } from '@tiptap/core';
import { pageTitleOf } from '@/lib/listed-entry';

const PAGE_TITLE_MAX_LENGTH = 200;
const PAGE_DESCRIPTION_MAX_LENGTH = 200;

const PERCENT_COMMENT = /%%[\s\S]*?%%/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|--!>)/g;
const MENTION_TOKEN = /<@(usr_[a-z0-9]{12})>/g;
const MENTION_RESIDUE = /@usr_[a-z0-9]{12}/;
const COMMENT_OPENER = /<!--|%%/;
const LITERAL = '\uFFFC';
const SKIPPED_BLOCKS: ReadonlySet<string> = new Set([
  'commentBlock',
  'rawMdxFallback',
  'codeBlock',
]);
const REPLACED_COMPONENTS: ReadonlySet<string> = new Set([
  'Mirror',
  'Excalidraw',
  'img',
  'CommonMarkImage',
  'WikiEmbedImage',
  'video',
  'WikiEmbedVideo',
  'audio',
  'WikiEmbedAudio',
  'File',
  'WikiEmbedFile',
  'Pdf',
  'Embed',
]);

export interface PageSummary {
  readonly title: string;
  readonly description: string;
}

type NameOf = (userId: string) => string;

interface Lead {
  readonly heading: string | undefined;
  readonly paragraph: string | undefined;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function withoutComments(text: string): string {
  return text.replace(PERCENT_COMMENT, '').replace(HTML_COMMENT, '');
}

function withNames(text: string, nameOf: NameOf, prefix = ''): string {
  return text.replace(MENTION_TOKEN, (token, userId: string) =>
    isUserMentionId(userId) ? `${prefix}${nameOf(userId)}` : token,
  );
}

function frontmatterText(
  provider: FrontmatterDocProvider,
  key: string,
  nameOf: NameOf,
): string | undefined {
  const binding = bindFrontmatterDoc(provider);
  const value = binding.current().map[key];
  binding.dispose();
  if (typeof value !== 'string') return undefined;
  const visible = collapse(withNames(withoutComments(value), nameOf));
  return visible === '' ? undefined : visible;
}

function hasMark(node: JSONContent, type: string): boolean {
  return node.marks?.some((mark) => mark.type === type) ?? false;
}

function attrText(node: JSONContent, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === 'string' ? value : '';
}

function wikiLinkLabel(node: JSONContent): string {
  const alias = attrText(node, 'alias').trim();
  if (alias !== '') return alias;
  const anchor = attrText(node, 'anchor');
  return anchor === '' ? attrText(node, 'target') : `${attrText(node, 'target')}#${anchor}`;
}

function rawText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  return (node.content ?? []).map(rawText).join('');
}

function visibleText(node: JSONContent): string {
  const text = node.text ?? '';
  return holdsWikiLabel(node) || hasMark(node, 'code') ? text : withoutHtmlTags(text);
}

function componentText(node: JSONContent, nameOf: NameOf): string {
  const name = attrText(node, 'componentName');
  if (name === 'img') return '';
  if (name === '') return withoutComments(rawComponentChildren(rawText(node)));
  if ((node.content?.length ?? 0) > 0) return childrenText(node, nameOf);
  return withoutComments(plainComponentChildren(node.attrs?.props?.children));
}

function childrenText(node: JSONContent, nameOf: NameOf): string {
  return (node.content ?? []).map((child) => shownText(child, nameOf)).join('');
}

function shownText(child: JSONContent, nameOf: NameOf): string {
  if (hasMark(child, 'comment')) return '';
  switch (child.type) {
    case 'text':
      return visibleText(child);
    case 'jsxInline':
      return componentText(child, nameOf);
    case 'hardBreak':
      return ' ';
    case 'userMention':
      return nameOf(attrText(child, 'userId'));
    case 'tag': {
      const value = attrText(child, 'value').trim();
      return value === '' ? '' : `#${value}`;
    }
    case 'wikiLink':
    case 'wikiLinkEmbed':
      return wikiLinkLabel(child);
    default:
      return '';
  }
}

function inlineText(node: JSONContent, nameOf: NameOf): string {
  return collapse(withNames(childrenText(node, nameOf), nameOf, '@'));
}

function detectionPiece(child: JSONContent): string {
  if (child.type === 'hardBreak') return '\n';
  if (child.type !== 'text') return LITERAL;
  const text = child.text ?? '';
  return hasMark(child, 'code') || hasMark(child, 'escapeMark')
    ? LITERAL.repeat(text.length)
    : text;
}

function opensComment(node: JSONContent): boolean {
  return COMMENT_OPENER.test((node.content ?? []).map(detectionPiece).join(''));
}

function isReplacedComponent(node: JSONContent): boolean {
  return (
    attrText(node, 'kind') === 'expression' ||
    REPLACED_COMPONENTS.has(attrText(node, 'componentName'))
  );
}

function leadOf(doc: JSONContent, nameOf: NameOf): Lead {
  let heading: string | undefined;
  let paragraph: string | undefined;
  let hidden = false;
  const visit = (node: JSONContent): void => {
    if (hidden || (heading !== undefined && paragraph !== undefined)) return;
    if (node.type !== undefined && SKIPPED_BLOCKS.has(node.type)) return;
    if (node.type === 'jsxComponent' && isReplacedComponent(node)) return;
    if (node.type !== 'heading' && node.type !== 'paragraph') {
      for (const child of node.content ?? []) visit(child);
      return;
    }
    if (opensComment(node)) {
      hidden = true;
      return;
    }
    if (node.type === 'paragraph' && isRawHtmlBlock(node.content)) return;
    const text = inlineText(node, nameOf);
    if (text === '' || MENTION_RESIDUE.test(text)) return;
    if (node.type === 'paragraph') paragraph ??= text;
    else if (node.attrs?.level === 1) heading ??= text;
  };
  visit(doc);
  return { heading, paragraph };
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(' ');
  return (space > max / 2 ? slice.slice(0, space) : slice).trimEnd();
}

function leafOf(documentPath: string): string | undefined {
  const leaf = pageTitleOf(documentPath).trim();
  return leaf === '' ? undefined : leaf;
}

export function pageSummaryOf(
  provider: FrontmatterDocProvider,
  editor: Editor | null,
  documentPath: string,
  untitled: string,
  nameOf: NameOf,
): PageSummary {
  const doc = editor?.isDestroyed ? undefined : editor?.state.doc;
  const lead: Lead =
    doc === undefined
      ? { heading: undefined, paragraph: undefined }
      : leadOf(restoreParserDocument(doc.toJSON()), nameOf);
  const title =
    frontmatterText(provider, 'title', nameOf) ?? lead.heading ?? leafOf(documentPath) ?? untitled;
  const description = frontmatterText(provider, 'description', nameOf) ?? lead.paragraph ?? '';
  return {
    title: cut(title, PAGE_TITLE_MAX_LENGTH),
    description: cut(description, PAGE_DESCRIPTION_MAX_LENGTH),
  };
}

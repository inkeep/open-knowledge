import {
  type FromProseMirrorOptions,
  fromPmMark,
  fromPmNode,
  type RemarkProseMirrorOptions,
  toPmMark,
  toPmNode,
} from '@handlewithcare/remark-prosemirror';
import type { Extensions, JSONContent } from '@tiptap/core';
import { getSchema } from '@tiptap/core';
import type { Mark as PmMark, Node as PmNode, Schema } from '@tiptap/pm/model';
import type {
  AlignType,
  Blockquote,
  Break,
  Code,
  Definition,
  Delete,
  Emphasis,
  FootnoteDefinition,
  FootnoteReference,
  Heading,
  Html,
  Image,
  ImageReference,
  InlineCode,
  Link,
  LinkData,
  LinkReference,
  List,
  ListItem,
  Nodes as MdastNodes,
  Parent as MdastParent,
  Root as MdastRoot,
  Paragraph,
  Strong,
  Table,
  TableCell,
  TableRow,
  Text,
  ThematicBreak,
} from 'mdast';
import type {
  MdxFlowExpression,
  MdxJsxAttribute,
  MdxJsxExpressionAttribute,
  MdxJsxFlowElement,
  MdxJsxTextElement,
  MdxTextExpression,
} from 'mdast-util-mdx';
import type { Processor } from 'unified';
import { VFileMessage } from 'vfile-message';
import type { RespelledMarkup } from '../bridge/parse-equivalence.ts';
import {
  createStructuralFreshnessChecker,
  type StructuralFreshnessChecker,
} from '../bridge/structural-freshness.ts';
import type { LinkStyle } from '../extensions/link-fidelity.ts';
import {
  createRegistry,
  jsxAttributeValue,
  unregisteredComponentReason,
} from '../registry/index.ts';
import type { PropDef, SerializeContext } from '../registry/types.ts';
import { resolveHeadingMentions } from '../utils/heading-scan.ts';
import { codeFenceInfo } from './code-fence.ts';
import {
  type AuthoredJsxSourceReader,
  createAuthoredJsxSourceReader,
  plainJsxFlowElement,
} from './jsx-authored-body.ts';
import type {
  CommentBlockMdast,
  CommentMdast,
  UnderlineMdast,
  UserMentionMdast,
  WikiLinkEmbedMdast,
  WikiLinkMdast,
} from './mdast-augmentation.ts';
import { parseWithFallback } from './parse-with-fallback.ts';
import {
  createParseProcessor,
  createSerializeProcessor,
  type ParserContextLayers,
  parseMd,
  parseMdToEditorMdast,
  parseMdToMdast,
  parserContextLayers,
  readRespelledMarkup,
  serializeMd,
} from './pipeline.ts';
import { authoredImageUrl, normalizeDocRelativeAssetUrl } from './resolve-image-url.ts';
import type { SerializeBlockMemo } from './serialize-block-memo.ts';
import { emitMdxJsxTextFromNode } from './serialize-helpers.ts';
import { isValidSourceLiteralRaw } from './source-literal.ts';
import { flattenCellBlocks } from './table-cell-flatten.ts';
import { toMarkdownHandlers } from './to-markdown-handlers.ts';
import {
  decodeInlineWhitespaceNumericCharRefRun,
  isInlineWhitespaceNumericCharRef,
} from './whitespace-char-ref.ts';

interface MdastToPmState {
  all: (node: MdastNodes) => PmNode[];
  one: (node: MdastNodes, parent: MdastParent | undefined) => PmNode | PmNode[] | null;
}

import './mdast-augmentation.ts';

interface MarkdownManagerOptions {
  extensions: Extensions;
  deriveStructuralFreshness?: boolean;
  unknownComponents?: 'structure' | 'source';
}

interface UnknownComponentParse {
  asSource: boolean;
}

export type { Nodes as MdastNode } from 'mdast';
export { markdownSourcePositions } from './block-positions.ts';
export { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
export { parseMarkdownReferences } from './parse-markdown-references.ts';
export { rawSourceDoc } from './parse-with-fallback.ts';
export { parseMarkdownToMdast } from './pipeline.ts';
export type { ParserContextLayers };
export { parseWithFallback };

export interface SerializeCallOptions {
  skipFreshnessDerive?: boolean;
  blockMemo?: SerializeBlockMemo;
}

interface FreshnessCheckerHolder {
  checker: StructuralFreshnessChecker | undefined;
}

interface ParseContext {
  resolveEmbed?: (target: string, sourcePath: string) => string | null;
  resolveSize?: (target: string, sourcePath: string) => number | null;
  sourcePath?: string;
}

type ParseContextHolder = { current: ParseContext };

export class MarkdownManager {
  private schema: Schema;
  private handlers: RemarkProseMirrorOptions['handlers'];
  private pmNodeHandlers: FromProseMirrorOptions<string, string>['nodeHandlers'];
  private pmMarkHandlers: FromProseMirrorOptions<string, string>['markHandlers'];
  private parseProcessor: Processor;
  private serializeProcessor: Processor;
  private parseCtx: ParseContextHolder = { current: {} };
  private freshnessHolder: FreshnessCheckerHolder = { checker: undefined };
  private unknownComponentParse: UnknownComponentParse = { asSource: false };
  private authoredJsxSource: AuthoredJsxSourceReader = createAuthoredJsxSourceReader([
    (sourceRaw) => this.schema.nodeFromJSON(this.parseWithFallback(sourceRaw)),
    (sourceRaw) =>
      this.schema.nodeFromJSON(
        this.parseUnknownComponentsAs(!this.unknownComponentParse.asSource, sourceRaw),
      ),
  ]);

  constructor(options: MarkdownManagerOptions) {
    this.schema = getSchema(options.extensions);
    this.unknownComponentParse.asSource = options.unknownComponents === 'source';
    this.handlers = buildMdastToPmHandlers(this.schema, this.parseCtx, this.unknownComponentParse);
    this.freshnessHolder.checker = options.deriveStructuralFreshness
      ? createStructuralFreshnessChecker({
          parse: (sourceRaw) => this.parseStructure(sourceRaw),
          canonicalName: (componentName) => registry.get(componentName)?.name ?? componentName,
        })
      : undefined;
    const { nodeHandlers, markHandlers } = buildPmToMdastHandlers(
      this.schema,
      this.freshnessHolder,
      this.authoredJsxSource,
    );
    this.pmNodeHandlers = nodeHandlers;
    this.pmMarkHandlers = markHandlers;

    this.parseProcessor = createParseProcessor({
      schema: this.schema,
      handlers: this.handlers,
      pmNodeHandlers: this.pmNodeHandlers,
      pmMarkHandlers: this.pmMarkHandlers,
    });
    this.serializeProcessor = createSerializeProcessor({ toMarkdownHandlers });
  }

  parse(markdown: string, opts?: ParseContext): JSONContent {
    if (!markdown.trim()) {
      return {
        type: 'doc',
        content: [{ type: 'paragraph', content: [] }],
      };
    }
    this.parseCtx.current = opts ?? {};
    try {
      const doc = parseMd(markdown, this.parseProcessor);
      return doc.toJSON() as JSONContent;
    } finally {
      this.parseCtx.current = {};
    }
  }

  get parsesUnknownComponentsAsSource(): boolean {
    return this.unknownComponentParse.asSource;
  }

  private parseStructure(markdown: string): JSONContent {
    return this.parseUnknownComponentsAs(false, markdown);
  }

  private parseUnknownComponentsAs(asSource: boolean, markdown: string): JSONContent {
    const configured = this.unknownComponentParse.asSource;
    this.unknownComponentParse.asSource = asSource;
    try {
      return this.parseWithFallback(markdown);
    } finally {
      this.unknownComponentParse.asSource = configured;
    }
  }

  parseToMdast(markdown: string): MdastRoot {
    return parseMdToMdast(markdown, this.parseProcessor);
  }

  readHeadingLabel(
    level: number,
    text: string,
    mentionName: (userId: string) => string,
  ): string | undefined {
    const source = `${'#'.repeat(level)} ${text}`;
    let root: MdastRoot;
    try {
      root = this.parseToMdast(source);
    } catch (error) {
      if (error instanceof VFileMessage) return undefined;
      throw error;
    }
    const [heading] = root.children;
    if (heading?.type !== 'heading' || root.children.length !== 1) return undefined;
    const parts: string[] = [];
    function append(node: MdastNodes): boolean {
      switch (node.type) {
        case 'text': {
          let start = 0;
          for (const span of node.data?.entityRefSpans ?? []) {
            parts.push(node.value.slice(start, span.offset));
            parts.push(decodeInlineWhitespaceNumericCharRefRun(span.raw) ?? span.raw);
            start = span.offset + span.length;
          }
          parts.push(node.value.slice(start));
          return true;
        }
        case 'inlineCode':
        case 'wikiLink':
          parts.push(node.value);
          return true;
        case 'userMention':
          parts.push(mentionName(node.userId));
          return true;
        case 'link':
          if (!node.children.length) break;
          return node.children.every(append);
        case 'strong':
        case 'emphasis':
        case 'delete':
        case 'underline':
        case 'mark':
          return node.children.every(append);
      }
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return false;
      parts.push(resolveHeadingMentions(source.slice(start, end), mentionName));
      return true;
    }
    return heading.children.every(append) ? parts.join('').trim() || undefined : undefined;
  }

  readRespelledMarkup(markdown: string): RespelledMarkup | undefined {
    return readRespelledMarkup(markdown, this.parseProcessor);
  }

  parseToEditorMdast(markdown: string): MdastRoot {
    if (!markdown.trim()) {
      return { type: 'root', children: [] };
    }
    return parseMdToEditorMdast(markdown, this.parseProcessor);
  }

  parserContextLayers(markdown: string): ParserContextLayers {
    return parserContextLayers(markdown);
  }

  parseWithFallback(markdown: string, opts?: ParseContext): JSONContent {
    if (!markdown.trim()) {
      return { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
    }
    return parseWithFallback(markdown, { parse: (md) => this.parse(md, opts) });
  }

  serialize(json: JSONContent, opts?: SerializeCallOptions): string {
    let doc: PmNode;
    try {
      doc = this.schema.nodeFromJSON(json) as PmNode;
    } catch (err) {
      const msg = `MarkdownManager.serialize() failed: schema rejected JSONContent (type=${json.type}, childCount=${json.content?.length ?? 0})`;
      throw new Error(msg, { cause: err });
    }
    const heldChecker = this.freshnessHolder.checker;
    if (opts?.skipFreshnessDerive) this.freshnessHolder.checker = undefined;
    try {
      return serializeMd(doc, this.serializeProcessor, {
        schema: this.schema,
        pmNodeHandlers: this.pmNodeHandlers,
        pmMarkHandlers: this.pmMarkHandlers,
        ...(opts?.blockMemo
          ? {
              blockMemo: {
                memo: opts.blockMemo,
                freshnessDerive: this.freshnessHolder.checker !== undefined,
              },
            }
          : {}),
      });
    } finally {
      this.freshnessHolder.checker = heldChecker;
    }
  }
}

const registry = createRegistry();

function destructureAttrs(
  attributes: Array<MdxJsxAttribute | MdxJsxExpressionAttribute>,
  props: PropDef[],
): Record<string, unknown> {
  const propMap = new Map<string, PropDef>();
  for (const p of props) {
    propMap.set(p.name, p);
  }

  const result: Record<string, unknown> = {};

  for (const attr of attributes) {
    if (attr.type === 'mdxJsxExpressionAttribute') continue;
    result[attr.name] = jsxAttributeValue(attr.value, propMap.get(attr.name));
  }

  return result;
}

function hasDirtyDescendant(node: PmNode): boolean {
  let found = false;
  node.descendants((child) => {
    if (found) return false;
    if (child.type.name === 'jsxInline') {
      if (child.attrs.sourceDirty) found = true;
      return false;
    }
    if (child.type.name === 'jsxComponent' && child.attrs.sourceDirty) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function effectiveDirty(node: PmNode, freshnessChecker?: StructuralFreshnessChecker): boolean {
  if (node.attrs.sourceDirty || hasDirtyDescendant(node)) return true;
  return freshnessChecker ? freshnessChecker.isDiverged(node.toJSON()) : false;
}

function isEmptyMdastParagraph(node: MdastNodes): boolean {
  if (node.type !== 'paragraph') return false;
  const children = node.children ?? [];
  if (children.length === 0) return true;
  return children.every((c) => c.type === 'text' && (c as Text).value === '');
}

interface InlineCodeFidelityData {
  sourceFenceChar?: string;
  sourceFenceLength?: number;
  sourcePadded?: boolean;
}

function withInlineCodeData(
  node: { type: 'inlineCode'; value: string },
  data: InlineCodeFidelityData | undefined,
): MdastNodes {
  if (!data) return node as unknown as MdastNodes;
  const dataEntry: InlineCodeFidelityData = {};
  if (data.sourceFenceChar) dataEntry.sourceFenceChar = data.sourceFenceChar;
  if (typeof data.sourceFenceLength === 'number') {
    dataEntry.sourceFenceLength = data.sourceFenceLength;
  }
  if (data.sourcePadded === true) {
    dataEntry.sourcePadded = true;
  }
  if (Object.keys(dataEntry).length === 0) return node as unknown as MdastNodes;
  return { ...node, data: dataEntry } as unknown as MdastNodes;
}

export function wrapAsInlineCode(
  children: MdastNodes[],
  data?: InlineCodeFidelityData,
): MdastNodes {
  if (children.length === 0) {
    return withInlineCodeData({ type: 'inlineCode', value: '' }, data);
  }
  if (children.every((c) => c.type === 'text')) {
    const val = children.map((c) => (c as Text).value).join('');
    return withInlineCodeData({ type: 'inlineCode', value: val }, data);
  }
  if (children.length === 1 && 'children' in children[0]) {
    const wrapper = children[0] as MdastNodes & { children: MdastNodes[] };
    return {
      ...wrapper,
      children: [wrapAsInlineCode(wrapper.children, data)],
    } as MdastNodes;
  }
  return withInlineCodeData(
    { type: 'inlineCode', value: extractTextFromMdastNodes(children) },
    data,
  );
}

function extractTextFromMdastNodes(nodes: MdastNodes[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += (node as Text).value;
    } else if ('children' in node && Array.isArray((node as { children?: unknown }).children)) {
      out += extractTextFromMdastNodes((node as { children: MdastNodes[] }).children);
    } else if ('value' in node && typeof (node as { value?: unknown }).value === 'string') {
      out += (node as { value: string }).value;
    }
  }
  return out;
}

import {
  AUDIO_EXTENSIONS,
  FILE_ATTACHMENT_EXTENSIONS,
  IMAGE_EXTENSIONS,
  VIDEO_EXTENSIONS,
} from '../constants/upload.ts';

const WIKI_EMBED_IMAGE_EXTS = IMAGE_EXTENSIONS;

import { extensionOf } from '../utils/extension.ts';
import { formatFileSize } from '../utils/file-size.ts';

function buildMdastToPmHandlers(
  schema: Schema,
  parseCtx: ParseContextHolder,
  unknownComponentParse: UnknownComponentParse,
): RemarkProseMirrorOptions['handlers'] {
  const n = schema.nodes;
  const m = schema.marks;

  const handlers: Record<string, unknown> = {};

  if (n.paragraph) {
    handlers.paragraph = (node: Paragraph, _: MdastParent, state: MdastToPmState) => {
      const flatChildren = state.all(node).flat();
      const hasBlockChildren = flatChildren.some((c) => c?.isBlock && !c?.isInline);
      const hasInlineChildren = flatChildren.some(
        (c) => c?.isInline || c?.isText || c?.isTextblock,
      );
      if (hasBlockChildren && !hasInlineChildren) {
        return flatChildren.length === 1 ? flatChildren[0] : flatChildren;
      }
      if (hasBlockChildren && hasInlineChildren) {
        const inlineOnly = flatChildren.filter((c) => !c?.isBlock || c?.isInline);
        const blockOnly = flatChildren.filter((c) => c?.isBlock && !c?.isInline);
        const result: PmNode[] = [];
        const para = n.paragraph.createAndFill(null, inlineOnly.length > 0 ? inlineOnly : null);
        if (para) result.push(para);
        result.push(...blockOnly);
        return result.length === 1 ? result[0] : result;
      }
      return n.paragraph.createAndFill(null, flatChildren.length > 0 ? flatChildren : null);
    };
  }
  if (n.blockquote) {
    handlers.blockquote = toPmNode(n.blockquote, (node: Blockquote) => ({
      sourceMarkerSpacings: node.data?.sourceMarkerSpacings ?? null,
    }));
  }

  if (n.tableCell) {
    const cellHandler =
      (nodeType: (typeof n)[string]) =>
      (node: MdastNodes, _: MdastParent, state: MdastToPmState) => {
        const children = state.all(node).flat();
        if (children.length > 0 && n.paragraph) {
          const para = n.paragraph.create(null, children);
          return nodeType.createAndFill(null, [para]);
        }
        return nodeType.createAndFill(null, null);
      };
    handlers.tableCell = cellHandler(n.tableCell);
  }
  if (n.tableRow) handlers.tableRow = toPmNode(n.tableRow);
  if (n.table && n.tableRow && n.tableCell) {
    handlers.table = (node: Table, _: MdastParent, state: MdastToPmState): PmNode | null => {
      const alignArray: ReadonlyArray<AlignType> = node.align ?? [];
      const rows = node.children ?? [];
      const pmRows: PmNode[] = [];
      for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
        const rowMdast = rows[rowIdx];
        if (rowMdast.type !== 'tableRow') continue;
        const cells = (rowMdast as TableRow).children ?? [];
        const pmCells: PmNode[] = [];
        for (let colIdx = 0; colIdx < cells.length; colIdx++) {
          const cellMdast = cells[colIdx] as TableCell;
          if (cellMdast.type !== 'tableCell') continue;
          const inlineChildren = state.all(cellMdast).flat();
          const wrapped =
            inlineChildren.length > 0 && n.paragraph
              ? [n.paragraph.create(null, inlineChildren)]
              : null;
          const align = alignArray[colIdx] ?? null;
          const cellType = rowIdx === 0 && n.tableHeader ? n.tableHeader : n.tableCell;
          const sourcePadding = cellMdast.data?.sourcePadding ?? null;
          const cellNode = cellType.createAndFill({ align, sourcePadding }, wrapped);
          if (cellNode) pmCells.push(cellNode);
        }
        const rowNode = n.tableRow.createAndFill(null, pmCells.length > 0 ? pmCells : null);
        if (rowNode) pmRows.push(rowNode);
      }
      const sourceDashCounts = node.data?.sourceDashCounts ?? null;
      const sourceOuterPipes = node.data?.sourceOuterPipes ?? null;
      const sourceAlignmentPadding = node.data?.sourceAlignmentPadding ?? null;
      return n.table.createAndFill(
        { sourceDashCounts, sourceOuterPipes, sourceAlignmentPadding },
        pmRows.length > 0 ? pmRows : null,
      );
    };
  }

  if (n.image) {
    handlers.image = (node: Image) => {
      const orig = node.url ?? '';
      const normalized = normalizeDocRelativeAssetUrl(orig, parseCtx.current.sourcePath);
      return n.image.createAndFill({
        src: normalized,
        alt: node.alt ?? null,
        title: node.title ?? null,
        sourceUrl: normalized !== orig ? orig : null,
        sourceUrlForm: node.data?.sourceUrlForm ?? null,
      });
    };
    if (n.imageReference) {
      handlers.imageReference = (node: ImageReference) =>
        n.imageReference.createAndFill({
          alt: node.alt ?? '',
          label: node.label ?? node.identifier ?? '',
          identifier: node.identifier ?? '',
          referenceType: node.referenceType ?? 'shortcut',
        });
    } else {
      handlers.imageReference = (node: ImageReference) =>
        n.image.createAndFill({
          src: '',
          alt: node.alt ?? null,
          title: null,
        });
    }
  }

  if (m.escapeMark) {
    handlers.text = (node: Text) => {
      const value: string = node.value ?? '';
      const sourceRaw = typeof node.data?.sourceRaw === 'string' ? node.data.sourceRaw : null;
      if (!value && !sourceRaw) return null;
      if (sourceRaw) {
        return m.sourceLiteral
          ? schema.text(value, [m.sourceLiteral.create({ sourceRaw })])
          : schema.text(value);
      }
      const escapedChars: Array<{ offset: number; char: string }> | undefined =
        node.data?.escapedChars;
      const entityRefSpans: Array<{ offset: number; length: number; raw: string }> | undefined =
        node.data?.entityRefSpans;
      if (!escapedChars?.length && !entityRefSpans?.length) {
        return schema.text(value);
      }
      type Marker =
        | { kind: 'escape'; offset: number; length: number }
        | { kind: 'entity'; offset: number; length: number; raw: string };
      const markers: Marker[] = [
        ...(escapedChars ?? []).map(
          (e) => ({ kind: 'escape', offset: e.offset, length: 1 }) as const,
        ),
        ...(entityRefSpans ?? []).map(
          (e) => ({ kind: 'entity', offset: e.offset, length: e.length, raw: e.raw }) as const,
        ),
      ];
      markers.sort((a, b) => a.offset - b.offset);
      const coalesced: Marker[] = [];
      for (const marker of markers) {
        const prev = coalesced[coalesced.length - 1];
        if (
          marker.kind === 'entity' &&
          prev?.kind === 'entity' &&
          prev.offset + prev.length === marker.offset &&
          decodeInlineWhitespaceNumericCharRefRun(prev.raw) !== null &&
          isInlineWhitespaceNumericCharRef(marker.raw)
        ) {
          coalesced[coalesced.length - 1] = {
            kind: 'entity',
            offset: prev.offset,
            length: prev.length + marker.length,
            raw: prev.raw + marker.raw,
          };
        } else {
          coalesced.push(marker);
        }
      }
      const fragments: PmNode[] = [];
      let lastIdx = 0;
      for (const marker of coalesced) {
        if (marker.offset > lastIdx) {
          const segment = value.slice(lastIdx, marker.offset);
          if (segment) fragments.push(schema.text(segment));
        }
        if (marker.offset < value.length) {
          const segmentText = value.slice(marker.offset, marker.offset + marker.length);
          if (segmentText) {
            if (marker.kind === 'escape') {
              fragments.push(schema.text(segmentText, [m.escapeMark.create()]));
            } else if (m.sourceLiteral) {
              const decodedWhitespace = decodeInlineWhitespaceNumericCharRefRun(marker.raw);
              fragments.push(
                schema.text(decodedWhitespace ?? segmentText, [
                  m.sourceLiteral.create({ sourceRaw: marker.raw }),
                ]),
              );
            } else {
              fragments.push(schema.text(segmentText));
            }
          }
          lastIdx = marker.offset + marker.length;
        }
      }
      if (lastIdx < value.length) {
        const remaining = value.slice(lastIdx);
        if (remaining) fragments.push(schema.text(remaining));
      }
      return fragments.length === 1 ? fragments[0] : fragments;
    };
  }

  if (m.code) {
    handlers.inlineCode = (node: InlineCode) =>
      schema.text(node.value, [
        m.code.create({
          sourceFenceChar: node.data?.sourceFenceChar ?? '`',
          sourceFenceLength:
            typeof node.data?.sourceFenceLength === 'number' ? node.data.sourceFenceLength : 1,
          sourcePadded: node.data?.sourcePadded === true,
        }),
      ]);
  }

  const strikeMark = m.strike ?? m.delete;
  if (strikeMark) {
    handlers.delete = toPmMark(strikeMark, (node: Delete) => ({
      sourceDelimiter: node.data?.sourceDelimiter === '~' ? '~' : '~~',
    }));
  }

  if (m.highlight) handlers.mark = toPmMark(m.highlight);

  if (m.underline) {
    handlers.underline = toPmMark(m.underline, (node: UnderlineMdast) => ({
      sourceForm: node.data?.sourceForm === 'ins' ? 'ins' : 'u',
    }));
  }

  if (m.comment) {
    handlers.comment = toPmMark(m.comment, (node: CommentMdast) => ({
      sourceForm: node.data?.sourceForm ?? 'percent',
    }));
  }

  if (n.commentBlock) {
    handlers.commentBlock = toPmNode(n.commentBlock, (node: CommentBlockMdast) => ({
      sourceForm: node.data?.sourceForm ?? 'percent',
      sourceLayout: node.data?.sourceLayout ?? 'block',
    }));
  }

  if (m.emphasis) {
    handlers.emphasis = toPmMark(m.emphasis, (node: Emphasis) => ({
      sourceDelimiter: node.data?.sourceDelimiter ?? '*',
    }));
  }

  if (m.strong) {
    handlers.strong = toPmMark(m.strong, (node: Strong) => ({
      sourceDelimiter: node.data?.sourceDelimiter ?? '**',
    }));
  }

  if (n.heading) {
    handlers.heading = toPmNode(n.heading, (node: Heading) => ({
      level: node.depth,
      headingStyle: node.data?.sourceStyle ?? 'atx',
      sourceTrailingHashes: node.data?.sourceTrailingHashes ?? null,
      sourceUnderlineLength: node.data?.sourceUnderlineLength ?? null,
      sourceContiguousNext: node.data?.sourceContiguousNext ?? false,
      sourceLeadingIndent: node.data?.sourceLeadingIndent ?? null,
      sourceInteriorSpacing: node.data?.sourceInteriorSpacing ?? null,
    }));
  }

  if (n.codeBlock) {
    handlers.code = (node: Code) => {
      const textContent = node.value ? [schema.text(node.value)] : [];
      const info = codeFenceInfo(node.lang, node.meta);
      return n.codeBlock.createAndFill(
        {
          language: info.language,
          meta: info.meta,
          fenceDelimiter: node.data?.sourceFenceChar ?? '`',
          fenceLength: node.data?.sourceFenceLength ?? 3,
          sourceStyle: node.data?.sourceStyle ?? 'fenced',
          sourceClosingFenceLength: node.data?.sourceClosingFenceLength ?? null,
          sourceUnclosedFence: node.data?.sourceUnclosedFence ?? false,
          sourceFenceIndent: node.data?.sourceFenceIndent ?? null,
          sourceInfoPadding: node.data?.sourceInfoPadding ?? null,
          sourceIndents: node.data?.sourceIndents ?? null,
        },
        textContent,
      );
    };
  }

  if (n.thematicBreak) {
    handlers.thematicBreak = (node: ThematicBreak) =>
      n.thematicBreak.createAndFill({
        sourceRaw: node.data?.sourceRaw ?? '---',
      });
  }

  if (n.hardBreak) {
    handlers.break = (node: Break) =>
      n.hardBreak.createAndFill({
        hardBreakStyle: node.data?.sourceStyle ?? 'spaces',
        sourceRaw: node.data?.sourceRaw ?? null,
      });
  }

  if (n.list) {
    handlers.list = toPmNode(n.list, (node: List) => ({
      ordered: !!node.ordered,
      start: node.start ?? 1,
      spread: !!node.spread,
      bulletMarker: node.data?.bulletMarker ?? null,
      listMarkerDelimiter: node.data?.listMarkerDelimiter ?? null,
    }));
  }
  if (n.listItem) {
    handlers.listItem = toPmNode(n.listItem, (node: ListItem) => ({
      checked: node.checked ?? null,
      spread: !!node.spread,
      sourceMarkerSpacing: node.data?.sourceMarkerSpacing ?? null,
      sourceOrdinal: node.data?.sourceOrdinal ?? null,
      sourceCheckboxChar: node.data?.sourceCheckboxChar ?? null,
      sourceContinuationIndent: node.data?.sourceContinuationIndent ?? null,
    }));
  }

  if (m.link) {
    const sourceLiteralMark = m.sourceLiteral;
    handlers.link = (node: Link, _parent: MdastParent, state: MdastToPmState) => {
      if ((node.children ?? []).length === 0) {
        const raw =
          typeof node.data?.sourceRaw === 'string' ? node.data.sourceRaw : `[](${node.url ?? ''})`;
        return raw
          ? sourceLiteralMark
            ? schema.text(raw, [sourceLiteralMark.create({ sourceRaw: raw })])
            : schema.text(raw)
          : null;
      }
      const children = state.all(node).flat();
      const mark = m.link.create({
        href: node.url ?? '',
        title: node.title ?? null,
        linkStyle: node.data?.sourceStyle ?? 'inline',
        refLabel: null,
        sourceUrlForm: node.data?.sourceUrlForm ?? null,
        sourceTitleMarker: node.data?.sourceTitleMarker ?? null,
      });
      return children.map((child) => child.mark(mark.addToSet(child.marks)));
    };

    handlers.linkReference = (node: LinkReference, _parent: MdastParent, state: MdastToPmState) => {
      if ((node.children ?? []).length === 0) {
        const raw =
          typeof node.data?.sourceRaw === 'string'
            ? node.data.sourceRaw
            : `[${node.label ?? ''}][${node.identifier ?? ''}]`;
        return raw
          ? sourceLiteralMark
            ? schema.text(raw, [sourceLiteralMark.create({ sourceRaw: raw })])
            : schema.text(raw)
          : null;
      }
      const children = state.all(node).flat();
      const mark = m.link.create({
        href: node.data?.resolvedUrl ?? '',
        title: node.data?.resolvedTitle ?? null,
        linkStyle: node.referenceType ?? 'shortcut',
        refLabel: node.label ?? node.identifier ?? null,
      });
      return children.map((child) => child.mark(mark.addToSet(child.marks)));
    };
  }

  if (n.htmlBlock) {
    handlers.html = (node: Html) => n.htmlBlock.createAndFill({ content: node.value ?? '' });
  }

  const linkDefNode = n.linkDefinition ?? n.linkRefDef;
  if (linkDefNode) {
    const hasUrlAttr = !!linkDefNode.spec.attrs?.url;
    const hasHrefAttr = !!linkDefNode.spec.attrs?.href;
    const hasIdentifierAttr = !!linkDefNode.spec.attrs?.identifier;
    const hasSourceLayoutAttr = !!linkDefNode.spec.attrs?.sourceLayout;
    const hasSourceTitleMarkerAttr = !!linkDefNode.spec.attrs?.sourceTitleMarker;
    const hasSourceUrlFormAttr = !!linkDefNode.spec.attrs?.sourceUrlForm;
    handlers.definition = (node: Definition) => {
      const attrs: Record<string, unknown> = {
        title: node.title ?? null,
      };
      if (hasIdentifierAttr) {
        attrs.identifier = node.identifier ?? '';
        attrs.label = node.label ?? node.identifier ?? '';
      } else {
        attrs.label = node.label ?? node.identifier ?? '';
      }
      if (hasUrlAttr) attrs.url = node.url ?? '';
      else if (hasHrefAttr) attrs.href = node.url ?? '';
      if (hasSourceLayoutAttr) attrs.sourceLayout = node.data?.sourceLayout ?? null;
      if (hasSourceTitleMarkerAttr) attrs.sourceTitleMarker = node.data?.sourceTitleMarker ?? null;
      if (hasSourceUrlFormAttr) attrs.sourceUrlForm = node.data?.sourceUrlForm ?? null;
      return linkDefNode.createAndFill(attrs);
    };
  }

  if (n.jsxComponent) {
    const rawFromData = (data: unknown): string | undefined => {
      if (data && typeof data === 'object' && 'sourceRaw' in data) {
        const raw = (data as { sourceRaw?: unknown }).sourceRaw;
        if (typeof raw === 'string') return raw;
      }
      return undefined;
    };

    handlers.mdxJsxFlowElement = (
      node: MdxJsxFlowElement,
      _: MdastParent,
      state: MdastToPmState,
    ) => {
      const name = node.name ?? '';
      const descriptor = registry.getOrWildcard(name);
      const authoredSource = rawFromData(node.data);
      if (
        unknownComponentParse.asSource &&
        descriptor.name === '*' &&
        authoredSource &&
        n.rawMdxFallback
      ) {
        return n.rawMdxFallback.createAndFill({ reason: unregisteredComponentReason(name) }, [
          schema.text(authoredSource),
        ]);
      }
      const structuredAttrs = destructureAttrs(node.attributes, descriptor.props);
      if (name === 'CommonMarkImage' && typeof structuredAttrs.src === 'string') {
        const origUrl = structuredAttrs.src;
        const normalized = normalizeDocRelativeAssetUrl(origUrl, parseCtx.current.sourcePath);
        if (normalized !== origUrl) {
          structuredAttrs.src = normalized;
          structuredAttrs.sourceUrl = origUrl;
        }
      }
      const children = state.all(node).flat();

      return n.jsxComponent.createAndFill(
        {
          componentName: descriptor.name === '*' ? name : descriptor.name,
          kind: 'element',
          attributes: node.attributes,
          sourceRaw: authoredSource ?? '',
          sourceDirty: false,
          props: structuredAttrs,
        },
        children.length ? children : undefined,
      );
    };
    const extractStringAttr = (node: MdxJsxTextElement, attrName: string): string | null => {
      const attr = node.attributes?.find(
        (a): a is MdxJsxAttribute => a.type === 'mdxJsxAttribute' && a.name === attrName,
      );
      if (!attr) return null;
      if (typeof attr.value === 'string') return attr.value;
      return null;
    };

    handlers.mdxJsxTextElement = (node: MdxJsxTextElement) => {
      if (node.name === 'InlineMath' && n.mathInline) {
        const formula = extractStringAttr(node, 'formula') ?? '';
        const id = extractStringAttr(node, 'id');
        return n.mathInline.create({ formula, id: id ?? null });
      }
      if (node.name === 'Tag' && n.tag) {
        const value = extractStringAttr(node, 'value') ?? '';
        return n.tag.create({ value });
      }
      const inlineName = node.name ?? '';
      const inlineDescriptor = inlineName ? registry.get(inlineName) : undefined;
      if (inlineDescriptor && n.jsxInline) {
        const structuredAttrs = destructureAttrs(node.attributes, inlineDescriptor.props);
        const raw = rawFromData(node.data) ?? '';
        const bodyText = (node.children ?? [])
          .map((c) => (c && typeof c === 'object' && 'value' in c ? String(c.value ?? '') : ''))
          .join('');
        if (bodyText) {
          structuredAttrs.children = bodyText;
        }
        return n.jsxInline.createAndFill({
          componentName: inlineDescriptor.name,
          attributes: node.attributes,
          sourceRaw: raw,
          sourceDirty: false,
          props: structuredAttrs,
        });
      }
      if (n.jsxInline) {
        const raw = rawFromData(node.data) ?? '';
        return n.jsxInline.createAndFill({}, raw ? [schema.text(raw)] : null);
      }
      return n.jsxComponent.createAndFill({
        sourceRaw: rawFromData(node.data) ?? '',
      });
    };

    handlers.mdxFlowExpression = (node: MdxFlowExpression) => {
      const raw = rawFromData(node.data) ?? `{${node.value ?? ''}}`;
      if (unknownComponentParse.asSource && n.rawMdxFallback) {
        return n.rawMdxFallback.createAndFill({ reason: unregisteredComponentReason('') }, [
          schema.text(raw),
        ]);
      }
      return n.jsxComponent.createAndFill({
        kind: 'expression',
        sourceRaw: raw,
        sourceDirty: false,
      });
    };
    handlers.mdxTextExpression = (node: MdxTextExpression) => {
      const source = rawFromData(node.data) ?? `{${node.value ?? ''}}`;
      return schema.text(source);
    };
  }

  if (n.userMention) {
    handlers.userMention = (node: UserMentionMdast) =>
      n.userMention.createAndFill({ userId: node.userId });
  }

  if (n.wikiLink) {
    handlers.wikiLink = (node: WikiLinkMdast) =>
      n.wikiLink.createAndFill({
        target: node.data?.target ?? '',
        alias: node.data?.alias ?? null,
        anchor: node.data?.anchor ?? null,
        sourceTarget: node.data?.sourceTarget ?? null,
        sourceAnchor: node.data?.sourceAnchor ?? null,
        sourceAlias: node.data?.sourceAlias ?? null,
      });
  }

  if (n.tag) {
    handlers.tag = (node: { type: 'tag'; value: string }) =>
      n.tag.createAndFill({ value: node.value });
  }

  if (n.wikiLinkEmbed) {
    handlers.wikiLinkEmbed = (node: WikiLinkEmbedMdast, parent?: MdastParent) => {
      const target = node.data?.target ?? '';
      const alias = node.data?.alias ?? null;
      const anchor = node.data?.anchor ?? null;
      const sourceTarget = node.data?.sourceTarget ?? null;
      const sourceAnchor = node.data?.sourceAnchor ?? null;
      const sourceAlias = node.data?.sourceAlias ?? null;
      const ext = extensionOf(target);
      const { resolveEmbed, sourcePath } = parseCtx.current;
      const resolved =
        resolveEmbed && sourcePath ? (resolveEmbed(target, sourcePath) ?? null) : null;

      const srcOrTarget = resolved ? `/${resolved}` : target;

      const isBlockContext =
        parent?.type === 'paragraph' &&
        Array.isArray(parent.children) &&
        parent.children.length === 1;

      if (
        isBlockContext &&
        WIKI_EMBED_IMAGE_EXTS.has(ext) &&
        n.jsxComponent &&
        registry.has('WikiEmbedImage')
      ) {
        return n.jsxComponent.createAndFill({
          componentName: 'WikiEmbedImage',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: false,
          props: {
            src: srcOrTarget,
            alt: alias ?? target,
            target,
            anchor,
            alias,
            sourceTarget,
            sourceAnchor,
            sourceAlias,
          },
        });
      }
      if (
        isBlockContext &&
        VIDEO_EXTENSIONS.has(ext) &&
        n.jsxComponent &&
        registry.has('WikiEmbedVideo')
      ) {
        return n.jsxComponent.createAndFill({
          componentName: 'WikiEmbedVideo',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: false,
          props: {
            src: srcOrTarget,
            title: alias ?? target,
            target,
            anchor,
            alias,
            sourceTarget,
            sourceAnchor,
            sourceAlias,
          },
        });
      }
      if (
        isBlockContext &&
        AUDIO_EXTENSIONS.has(ext) &&
        n.jsxComponent &&
        registry.has('WikiEmbedAudio')
      ) {
        return n.jsxComponent.createAndFill({
          componentName: 'WikiEmbedAudio',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: false,
          props: {
            src: srcOrTarget,
            title: alias ?? target,
            target,
            anchor,
            alias,
            sourceTarget,
            sourceAnchor,
            sourceAlias,
          },
        });
      }
      if (
        isBlockContext &&
        FILE_ATTACHMENT_EXTENSIONS.has(ext) &&
        n.jsxComponent &&
        registry.has('WikiEmbedFile')
      ) {
        const { resolveSize } = parseCtx.current;
        const sizeBytes =
          resolveSize && sourcePath ? (resolveSize(target, sourcePath) ?? null) : null;
        const size = sizeBytes !== null ? formatFileSize(sizeBytes) : null;
        return n.jsxComponent.createAndFill({
          componentName: 'WikiEmbedFile',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: false,
          props: {
            src: srcOrTarget,
            target,
            anchor,
            alias,
            size,
            sourceTarget,
            sourceAnchor,
            sourceAlias,
          },
        });
      }

      const label = alias || (anchor ? `${target}#${anchor}` : target);
      if (m.link) {
        const linkMark = m.link.create({
          href: srcOrTarget,
          title: null,
          linkStyle: 'inline',
          refLabel: null,
          sourceForm: 'wikiembed',
          target,
          anchor,
          alias,
          sourceTarget,
          sourceAnchor,
          sourceAlias,
        });
        return schema.text(label, [linkMark]);
      }

      throw new Error(
        '[wikiLinkEmbed handler] schema lacks `link` mark — cannot dispatch ' +
          'without violating the STOP rule against emitting PM wikiLinkEmbed server-side',
      );
    };
  }

  const blockUnknownHandler = (node: {
    type: string;
    position?: { start: { offset: number }; end: { offset: number } };
    value?: string;
  }) => {
    const sourceRaw = node.value != null ? node.value : `«unknown:${node.type}»`;
    if (n.rawMdxFallback) {
      console.warn(
        JSON.stringify({
          event: 'unknown-mdast-type',
          type: node.type,
          reason: `Unhandled block mdast: ${node.type}`,
        }),
      );
      return n.rawMdxFallback.createAndFill(
        { reason: `Unhandled block mdast: ${node.type}` },
        sourceRaw ? [schema.text(sourceRaw)] : null,
      );
    }
    return null;
  };
  const inlineUnknownHandler = (node: { type: string; value?: string }) => {
    console.warn(
      JSON.stringify({
        event: 'unknown-mdast-type',
        type: node.type,
        reason: `Unhandled inline mdast: ${node.type}`,
      }),
    );
    if (node.value != null) return schema.text(node.value);
    return schema.text(`«unknown:${node.type}»`);
  };

  if (n.mathInline) {
    handlers.inlineMath = (node: {
      type: 'inlineMath';
      value?: string;
      data?: { sourceDelimiter?: string };
    }) =>
      n.mathInline.create({
        formula: node.value ?? '',
        sourceDelimiter: node.data?.sourceDelimiter ?? null,
      });
  }

  handlers.math ||= blockUnknownHandler;
  handlers.inlineMath ||= inlineUnknownHandler;

  if (n.footnoteReference) {
    handlers.footnoteReference = (node: FootnoteReference) =>
      n.footnoteReference.create({
        identifier: node.identifier,
        label: node.label ?? node.identifier,
      });
  } else {
    handlers.footnoteReference ||= (node: FootnoteReference) => {
      console.warn(
        JSON.stringify({
          event: 'unknown-mdast-type',
          type: 'footnoteReference',
          reason: 'FootnoteReference extension missing — recovering [^id] source',
        }),
      );
      return schema.text(`[^${node.label ?? node.identifier}]`);
    };
  }
  if (n.footnoteDefinition) {
    handlers.footnoteDefinition = toPmNode(n.footnoteDefinition, (node: MdastNodes) => {
      const def = node as FootnoteDefinition;
      return {
        identifier: def.identifier,
        label: def.label ?? def.identifier,
      };
    });
  } else {
    handlers.footnoteDefinition ||= (node: FootnoteDefinition) => {
      console.warn(
        JSON.stringify({
          event: 'unknown-mdast-type',
          type: 'footnoteDefinition',
          reason: 'FootnoteDefinition extension missing — recovering [^id]: marker',
        }),
      );
      const marker = `[^${node.label ?? node.identifier}]: `;
      if (n.paragraph) {
        return n.paragraph.create(null, schema.text(marker));
      }
      return null;
    };
  }

  handlers.rawMdxFallbackMdast = (node: {
    type: 'rawMdxFallbackMdast';
    originalType: string;
    value: string;
    unresolvedPosition?: boolean;
    position?: { start: { offset: number }; end: { offset: number } };
  }) => {
    if (!n.rawMdxFallback) return null;
    const span = node.position
      ? {
          start: node.position.start?.offset ?? 0,
          end: node.position.end?.offset ?? 0,
        }
      : { start: 0, end: 0 };
    console.warn(
      JSON.stringify({
        event: 'unknown-mdast-type',
        type: node.originalType,
        reason: `Unhandled mdast: ${node.originalType}`,
        unresolvedPosition: node.unresolvedPosition ?? false,
      }),
    );
    return n.rawMdxFallback.createAndFill(
      {
        reason: `Unhandled mdast: ${node.originalType}`,
        originalSpan: span,
      },
      node.value ? [schema.text(node.value)] : null,
    );
  };

  return handlers as RemarkProseMirrorOptions['handlers'];
}

function buildPmToMdastHandlers(
  schema: Schema,
  freshness: FreshnessCheckerHolder,
  authoredJsxSource: AuthoredJsxSourceReader,
): {
  nodeHandlers: FromProseMirrorOptions<string, string>['nodeHandlers'];
  markHandlers: FromProseMirrorOptions<string, string>['markHandlers'];
} {
  const nodeHandlers: NonNullable<FromProseMirrorOptions<string, string>['nodeHandlers']> = {};
  const markHandlers: NonNullable<FromProseMirrorOptions<string, string>['markHandlers']> = {};
  const n = schema.nodes;
  const m = schema.marks;

  if (n.paragraph) nodeHandlers.paragraph = fromPmNode('paragraph');
  if (n.blockquote) {
    nodeHandlers.blockquote = fromPmNode('blockquote', (pmNode: PmNode) => {
      const spacings = pmNode.attrs.sourceMarkerSpacings;
      const data: { sourceMarkerSpacings?: Array<number | 'single' | 'none' | 'lazy'> } = {};
      if (Array.isArray(spacings) && spacings.length > 0) {
        data.sourceMarkerSpacings = spacings;
      }
      return Object.keys(data).length > 0 ? { data } : {};
    });
  }

  if (n.heading) {
    nodeHandlers.heading = fromPmNode('heading', (pmNode: PmNode) => ({
      depth: pmNode.attrs.level,
      data: {
        sourceStyle: pmNode.attrs.headingStyle,
        sourceTrailingHashes: pmNode.attrs.sourceTrailingHashes ?? undefined,
        sourceUnderlineLength: pmNode.attrs.sourceUnderlineLength ?? undefined,
        sourceContiguousNext: pmNode.attrs.sourceContiguousNext === true ? true : undefined,
        sourceLeadingIndent: pmNode.attrs.sourceLeadingIndent ?? undefined,
        sourceInteriorSpacing: pmNode.attrs.sourceInteriorSpacing ?? undefined,
      },
    }));
  }

  if (n.codeBlock) {
    nodeHandlers.codeBlock = (pmNode: PmNode) => {
      const sourceStyle: 'indented' | 'fenced' =
        pmNode.attrs.sourceStyle === 'indented' ? 'indented' : 'fenced';
      const lang = sourceStyle === 'indented' ? null : (pmNode.attrs.language ?? null);
      const meta = sourceStyle === 'indented' ? null : (pmNode.attrs.meta ?? null);
      return {
        type: 'code' as const,
        lang,
        meta,
        value: pmNode.textContent ?? '',
        data: {
          sourceFenceChar: pmNode.attrs.fenceDelimiter,
          sourceFenceLength: pmNode.attrs.fenceLength,
          sourceStyle,
          sourceClosingFenceLength: pmNode.attrs.sourceClosingFenceLength ?? undefined,
          sourceUnclosedFence: pmNode.attrs.sourceUnclosedFence === true ? true : undefined,
          sourceFenceIndent: pmNode.attrs.sourceFenceIndent ?? undefined,
          sourceInfoPadding: pmNode.attrs.sourceInfoPadding ?? undefined,
          sourceIndents: pmNode.attrs.sourceIndents ?? undefined,
        },
      };
    };
  }

  if (n.thematicBreak) {
    nodeHandlers.thematicBreak = (pmNode: PmNode) => ({
      type: 'thematicBreak' as const,
      data: { sourceRaw: pmNode.attrs.sourceRaw },
    });
  }

  if (n.hardBreak) {
    nodeHandlers.hardBreak = (pmNode: PmNode) => ({
      type: 'break' as const,
      data: {
        sourceStyle: pmNode.attrs.hardBreakStyle,
        ...(typeof pmNode.attrs.sourceRaw === 'string' && pmNode.attrs.sourceRaw.length > 0
          ? { sourceRaw: pmNode.attrs.sourceRaw }
          : {}),
      },
    });
  }

  if (n.list) {
    nodeHandlers.list = fromPmNode('list', (pmNode: PmNode) => ({
      ordered: pmNode.attrs.ordered ?? false,
      start: pmNode.attrs.ordered ? (pmNode.attrs.start ?? 1) : null,
      spread: pmNode.attrs.spread ?? false,
      data: {
        bulletMarker: pmNode.attrs.bulletMarker,
        listMarkerDelimiter: pmNode.attrs.listMarkerDelimiter,
      },
    }));
  }

  if (n.listItem) {
    nodeHandlers.listItem = (pmNode: PmNode, _parent, state) => {
      const children = state.all(pmNode);
      const stripped =
        children.length > 1 && isEmptyMdastParagraph(children[0]) ? children.slice(1) : children;
      const itemData: NonNullable<ListItem['data']> = {};
      if (typeof pmNode.attrs.sourceMarkerSpacing === 'number') {
        itemData.sourceMarkerSpacing = pmNode.attrs.sourceMarkerSpacing;
      }
      if (typeof pmNode.attrs.sourceOrdinal === 'number') {
        itemData.sourceOrdinal = pmNode.attrs.sourceOrdinal;
      }
      if (pmNode.attrs.sourceCheckboxChar === 'X') {
        itemData.sourceCheckboxChar = 'X';
      }
      if (typeof pmNode.attrs.sourceContinuationIndent === 'number') {
        itemData.sourceContinuationIndent = pmNode.attrs.sourceContinuationIndent;
      }
      return {
        type: 'listItem' as const,
        checked: pmNode.attrs.checked ?? null,
        spread: pmNode.attrs.spread ?? false,
        ...(Object.keys(itemData).length > 0 ? { data: itemData } : {}),
        children: stripped,
      } as ListItem;
    };
  }

  if (n.table) {
    nodeHandlers.table = (pmNode: PmNode, _parent, state) => {
      const childrenMdast = state.all(pmNode);
      const align: AlignType[] = [];
      const firstRow = pmNode.firstChild;
      if (firstRow) {
        firstRow.forEach((cell) => {
          const a = cell.attrs.align;
          align.push(a === 'left' || a === 'right' || a === 'center' ? a : null);
        });
      }
      const rows = childrenMdast.filter(
        (c): c is TableRow => (c as MdastNodes).type === 'tableRow',
      );
      const sourceDashCounts = pmNode.attrs.sourceDashCounts;
      const tableData: NonNullable<Table['data']> = {};
      if (Array.isArray(sourceDashCounts) && sourceDashCounts.length > 0) {
        tableData.sourceDashCounts = sourceDashCounts as number[];
      }
      const outerPipes = pmNode.attrs.sourceOuterPipes;
      if (
        outerPipes !== null &&
        typeof outerPipes === 'object' &&
        typeof (outerPipes as { leading?: unknown }).leading === 'boolean' &&
        typeof (outerPipes as { trailing?: unknown }).trailing === 'boolean'
      ) {
        tableData.sourceOuterPipes = outerPipes as { leading: boolean; trailing: boolean };
      }
      const alignPadding = pmNode.attrs.sourceAlignmentPadding;
      if (Array.isArray(alignPadding) && alignPadding.length > 0) {
        tableData.sourceAlignmentPadding = alignPadding as Array<{ left: number; right: number }>;
      }
      const data: Table['data'] | undefined =
        Object.keys(tableData).length > 0 ? tableData : undefined;
      const result: Table = {
        type: 'table' as const,
        align,
        children: rows,
      };
      if (data) result.data = data;
      return result;
    };
  }
  if (n.tableRow) nodeHandlers.tableRow = fromPmNode('tableRow');
  const buildCellNode = (pmNode: PmNode, children: MdastNodes[]): TableCell => {
    const cell: TableCell = { type: 'tableCell', children: flattenCellBlocks(children) };
    const padding = pmNode.attrs.sourcePadding;
    if (
      padding !== null &&
      typeof padding === 'object' &&
      typeof (padding as { left?: unknown }).left === 'number' &&
      typeof (padding as { right?: unknown }).right === 'number'
    ) {
      cell.data = { sourcePadding: padding as { left: number; right: number } };
    }
    return cell;
  };
  if (n.tableCell)
    nodeHandlers.tableCell = (pmNode: PmNode, _parent, state) =>
      buildCellNode(pmNode, state.all(pmNode));
  if (n.tableHeader)
    nodeHandlers.tableHeader = (pmNode: PmNode, _parent, state) =>
      buildCellNode(pmNode, state.all(pmNode));

  if (n.image) {
    nodeHandlers.image = (pmNode: PmNode) => {
      const result: Image = {
        type: 'image' as const,
        url: authoredImageUrl(pmNode.attrs.src, pmNode.attrs.sourceUrl),
        alt: pmNode.attrs.alt,
        title: pmNode.attrs.title,
      };
      if (pmNode.attrs.sourceUrlForm === 'angle-bracketed') {
        result.data = { sourceUrlForm: 'angle-bracketed' };
      }
      return result;
    };
  }

  if (n.imageReference) {
    nodeHandlers.imageReference = (pmNode: PmNode) => {
      const label = (pmNode.attrs.label as string) ?? '';
      const identifier = (pmNode.attrs.identifier as string) ?? label;
      return {
        type: 'imageReference' as const,
        alt: (pmNode.attrs.alt as string) ?? '',
        identifier,
        label: label || identifier,
        referenceType:
          (pmNode.attrs.referenceType as 'full' | 'collapsed' | 'shortcut') ?? 'shortcut',
      };
    };
  }

  if (n.htmlBlock) {
    nodeHandlers.htmlBlock = (pmNode: PmNode) => ({
      type: 'html' as const,
      value: pmNode.attrs.content,
    });
  }

  const linkDefNodeSer = n.linkDefinition ?? n.linkRefDef;
  if (linkDefNodeSer) {
    const linkDefName = n.linkDefinition ? 'linkDefinition' : 'linkRefDef';
    nodeHandlers[linkDefName] = (pmNode: PmNode) => {
      const data: import('mdast').DefinitionData = {};
      const layout = pmNode.attrs.sourceLayout;
      if (layout === 'multiline' || layout === 'inline') {
        data.sourceLayout = layout;
      }
      const marker = pmNode.attrs.sourceTitleMarker;
      if (marker === 'single' || marker === 'double' || marker === 'paren') {
        data.sourceTitleMarker = marker;
      }
      if (pmNode.attrs.sourceUrlForm === 'angle-bracketed') {
        data.sourceUrlForm = 'angle-bracketed';
      }
      const result: Definition = {
        type: 'definition' as const,
        identifier: pmNode.attrs.identifier ?? pmNode.attrs.label ?? '',
        label: pmNode.attrs.label ?? pmNode.attrs.identifier ?? '',
        url: pmNode.attrs.url ?? pmNode.attrs.href ?? '',
        title: pmNode.attrs.title,
      };
      if (Object.keys(data).length > 0) result.data = data;
      return result;
    };
  }

  if (n.jsxComponent) {
    nodeHandlers.jsxComponent = (pmNode: PmNode, _parent: PmNode | undefined, state) => {
      if (pmNode.attrs.kind === 'expression') {
        return {
          type: 'html' as const,
          value: (pmNode.attrs.sourceRaw as string) ?? '',
        };
      }
      const storedName = (pmNode.attrs.componentName as string) || null;
      const meta = registry.getOrWildcard(storedName ?? '*');
      const componentName = meta.name === '*' ? storedName : meta.name;
      const preservedAttrs = Array.isArray(pmNode.attrs.attributes)
        ? (pmNode.attrs.attributes as Array<MdxJsxAttribute | MdxJsxExpressionAttribute>)
        : [];

      const verbatim = (): MdxJsxFlowElement => ({
        type: 'mdxJsxFlowElement',
        name: componentName,
        attributes: preservedAttrs,
        children: [],
        data: { sourceRaw: String(pmNode.attrs.sourceRaw) },
      });

      if (!effectiveDirty(pmNode, freshness.checker) && pmNode.attrs.sourceRaw) return verbatim();

      const serializeContext: SerializeContext = {
        all: (node) => state.all(node) as MdastNodes[],
        registry,
        serializeChildren: () => {
          throw new Error(
            'SerializeContext.serializeChildren is not available in the PM→mdast handler. ' +
              'Compat descriptors that need markdown-byte body rendering must emit a marker ' +
              'mdast node and let the to-markdown handler render the body via state.containerFlow.',
          );
        },
      };
      const emitted = meta.serialize(pmNode, serializeContext);
      const element = plainJsxFlowElement(emitted, componentName);
      if (!element || hasDirtyDescendant(pmNode)) return emitted;
      const authored = authoredJsxSource.read(pmNode, element, (node) =>
        meta.serialize(node, serializeContext),
      );
      if (!authored) return element;
      if (authored.kind === 'verbatim') return verbatim();
      return { ...element, data: { ...element.data, sourceBody: authored.body } };
    };
  }

  if (n.rawMdxFallback) {
    nodeHandlers.rawMdxFallback = (pmNode: PmNode) => {
      const raw = pmNode.textContent ?? '';
      const reason = typeof pmNode.attrs.reason === 'string' ? pmNode.attrs.reason : '';
      const span = pmNode.attrs.originalSpan;
      const originalSpan =
        span && typeof span === 'object' && 'start' in span && 'end' in span
          ? {
              start: Number((span as { start: unknown }).start) || 0,
              end: Number((span as { end: unknown }).end) || 0,
            }
          : { start: 0, end: 0 };
      return {
        type: 'rawMdxFallback' as const,
        value: raw,
        data: { reason, originalSpan },
      } as unknown as MdastNodes;
    };
  }

  if (n.jsxInline) {
    nodeHandlers.jsxInline = (pmNode: PmNode) => {
      const storedName = (pmNode.attrs.componentName as string) || '';
      const meta = storedName ? registry.get(storedName) : undefined;
      const componentName = meta?.name ?? storedName;
      if (componentName && pmNode.attrs.sourceDirty) {
        return emitMdxJsxTextFromNode(componentName, pmNode, meta?.props);
      }
      const attrsFromNode = pmNode.attrs.attributes;
      const raw = (pmNode.attrs.sourceRaw as string) || pmNode.textContent || '';
      return {
        type: 'mdxJsxTextElement' as const,
        name: componentName || null,
        attributes: Array.isArray(attrsFromNode) ? attrsFromNode : [],
        children: [],
        data: { sourceRaw: String(raw) },
      };
    };
  }

  if (n.mathInline) {
    nodeHandlers.mathInline = (pmNode: PmNode) => {
      const formula = (pmNode.attrs.formula as string) ?? '';
      const id = pmNode.attrs.id;
      if (typeof id === 'string' && id.length > 0) {
        return {
          type: 'mdxJsxTextElement' as const,
          name: 'InlineMath',
          attributes: [
            { type: 'mdxJsxAttribute' as const, name: 'formula', value: formula },
            { type: 'mdxJsxAttribute' as const, name: 'id', value: id },
          ],
          children: [],
        } as unknown as MdastNodes;
      }
      const sourceDelimiter = pmNode.attrs.sourceDelimiter;
      return {
        type: 'inlineMath' as const,
        value: formula,
        ...(typeof sourceDelimiter === 'string' && sourceDelimiter.length > 0
          ? { data: { sourceDelimiter } }
          : {}),
      } as unknown as MdastNodes;
    };
  }

  if (n.userMention) {
    nodeHandlers.userMention = (node: PmNode) => ({
      type: 'userMention',
      userId: String(node.attrs.userId ?? ''),
    });
  }

  if (n.wikiLink) {
    nodeHandlers.wikiLink = (pmNode: PmNode) => {
      const target: string = pmNode.attrs.target ?? '';
      const anchor: string | null = pmNode.attrs.anchor ?? null;
      const alias: string | null = pmNode.attrs.alias ?? null;
      const label = alias ? alias : anchor ? `${target}#${anchor}` : target;
      const sourceTarget: string | null =
        typeof pmNode.attrs.sourceTarget === 'string' ? pmNode.attrs.sourceTarget : null;
      const sourceAnchor: string | null =
        typeof pmNode.attrs.sourceAnchor === 'string' ? pmNode.attrs.sourceAnchor : null;
      const sourceAlias: string | null =
        typeof pmNode.attrs.sourceAlias === 'string' ? pmNode.attrs.sourceAlias : null;
      return {
        type: 'wikiLink' as const,
        value: label,
        data: { target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias },
        children: [{ type: 'text' as const, value: label }],
      } as unknown as MdastNodes;
    };
  }

  if (n.tag) {
    nodeHandlers.tag = (pmNode: PmNode) =>
      ({
        type: 'tag' as const,
        value: String(pmNode.attrs.value ?? ''),
      }) as unknown as MdastNodes;
  }

  if (n.wikiLinkEmbed) {
    nodeHandlers.wikiLinkEmbed = (pmNode: PmNode) => {
      const target: string = pmNode.attrs.target ?? '';
      const anchor: string | null = pmNode.attrs.anchor ?? null;
      const alias: string | null = pmNode.attrs.alias ?? null;
      const label = alias ? alias : anchor ? `${target}#${anchor}` : target;
      return {
        type: 'wikiLinkEmbed' as const,
        value: label,
        data: { target, anchor, alias },
        children: [{ type: 'text' as const, value: label }],
      } as unknown as MdastNodes;
    };
  }

  if (m.emphasis) {
    markHandlers.emphasis = fromPmMark('emphasis', (mark: PmMark) => ({
      data: { sourceDelimiter: mark.attrs.sourceDelimiter },
    }));
  }

  if (m.strong) {
    markHandlers.strong = fromPmMark('strong', (mark: PmMark) => ({
      data: { sourceDelimiter: mark.attrs.sourceDelimiter },
    }));
  }

  if (m.code) {
    markHandlers.code = (mark: PmMark, _parent: PmNode, children: MdastNodes[]) => {
      const sourceFenceChar = mark.attrs.sourceFenceChar as string | undefined;
      const sourceFenceLength = mark.attrs.sourceFenceLength as number | undefined;
      const sourcePadded = mark.attrs.sourcePadded === true ? true : undefined;
      return wrapAsInlineCode(children, { sourceFenceChar, sourceFenceLength, sourcePadded });
    };
  }

  const strikeMark = m.strike ?? m.delete;
  if (strikeMark) {
    const name = m.strike ? 'strike' : 'delete';
    markHandlers[name] = fromPmMark('delete', (mark: PmMark) => ({
      data: { sourceDelimiter: mark.attrs.sourceDelimiter === '~' ? '~' : '~~' },
    }));
  }

  if (m.highlight) {
    markHandlers.highlight = fromPmMark('mark');
  }

  if (m.underline) {
    markHandlers.underline = fromPmMark('underline', (mark: PmMark) => ({
      data: { sourceForm: mark.attrs.sourceForm === 'ins' ? 'ins' : 'u' },
    }));
  }

  if (m.comment) {
    markHandlers.comment = fromPmMark('comment', (mark: PmMark) => ({
      data: { sourceForm: mark.attrs.sourceForm === 'html' ? 'html' : 'percent' },
    }));
  }

  if (n.commentBlock) {
    nodeHandlers.commentBlock = fromPmNode('commentBlock', (pmNode: PmNode) => ({
      data: {
        sourceForm: pmNode.attrs.sourceForm === 'html' ? 'html' : 'percent',
        sourceLayout: pmNode.attrs.sourceLayout === 'inline' ? 'inline' : 'block',
      },
    }));
  }

  if (n.footnoteReference) {
    nodeHandlers.footnoteReference = (pmNode: PmNode) => {
      const identifier = String(pmNode.attrs.identifier ?? '');
      const label = pmNode.attrs.label ? String(pmNode.attrs.label) : identifier;
      const node: FootnoteReference = { type: 'footnoteReference', identifier, label };
      return node as unknown as MdastNodes;
    };
  }
  if (n.footnoteDefinition) {
    nodeHandlers.footnoteDefinition = fromPmNode('footnoteDefinition', (pmNode: PmNode) => ({
      identifier: String(pmNode.attrs.identifier ?? ''),
      label: pmNode.attrs.label
        ? String(pmNode.attrs.label)
        : String(pmNode.attrs.identifier ?? ''),
    }));
  }

  if (m.link) {
    markHandlers.link = (mark: PmMark, _parent: PmNode, children: MdastNodes[]) => {
      if (mark.attrs.sourceForm === 'wikiembed') {
        const target =
          typeof mark.attrs.target === 'string' && mark.attrs.target.length > 0
            ? mark.attrs.target
            : (mark.attrs.href ?? '');
        const anchor: string | null =
          typeof mark.attrs.anchor === 'string' && mark.attrs.anchor.length > 0
            ? mark.attrs.anchor
            : null;
        let alias: string | null =
          typeof mark.attrs.alias === 'string' && mark.attrs.alias.length > 0
            ? mark.attrs.alias
            : null;
        const sourceTarget: string | null =
          typeof mark.attrs.sourceTarget === 'string' ? mark.attrs.sourceTarget : null;
        const sourceAnchor: string | null =
          typeof mark.attrs.sourceAnchor === 'string' ? mark.attrs.sourceAnchor : null;
        const sourceAlias: string | null =
          typeof mark.attrs.sourceAlias === 'string' ? mark.attrs.sourceAlias : null;
        let label = alias ? alias : anchor ? `${target}#${anchor}` : target;
        const visibleText = children
          .map((child) => ('value' in child && typeof child.value === 'string' ? child.value : ''))
          .join('');
        if (visibleText !== label && visibleText.trim().length > 0 && !visibleText.includes(']]')) {
          alias = visibleText;
          label = visibleText;
        }
        return {
          type: 'wikiLinkEmbed' as const,
          value: label,
          data: { target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias },
          children: [{ type: 'text' as const, value: label }],
        } as unknown as MdastNodes;
      }
      const style: LinkStyle | undefined = mark.attrs.linkStyle;
      if (style === 'autolink') {
        return {
          type: 'link' as const,
          url: mark.attrs.href ?? '',
          title: null,
          children,
          data: { sourceStyle: 'autolink' },
        } as Link;
      }
      if (style === 'gfm-autolink') {
        return {
          type: 'link' as const,
          url: mark.attrs.href ?? '',
          title: null,
          children,
          data: { sourceStyle: 'gfm-autolink' },
        } as Link;
      }
      if (style === 'inline' || !style) {
        const data: LinkData = {};
        if (mark.attrs.sourceUrlForm === 'angle-bracketed') {
          data.sourceUrlForm = 'angle-bracketed';
        }
        const titleMarker = mark.attrs.sourceTitleMarker;
        if (titleMarker === 'single' || titleMarker === 'double' || titleMarker === 'paren') {
          data.sourceTitleMarker = titleMarker;
        }
        const result = {
          type: 'link' as const,
          url: mark.attrs.href ?? '',
          title: mark.attrs.title ?? null,
          children,
          ...(Object.keys(data).length > 0 ? { data } : {}),
        } as Link;
        return result;
      }
      return {
        type: 'linkReference' as const,
        identifier: (mark.attrs.refLabel ?? '').toLowerCase(),
        label: mark.attrs.refLabel,
        referenceType: style,
        children,
      } as LinkReference;
    };
  }

  if (m.escapeMark) {
    markHandlers.escapeMark = (_mark: PmMark, _parent: PmNode, children: MdastNodes[]) => {
      for (const child of children) {
        if (child.type === 'text' && child.value) {
          const textChild = child as Text;
          textChild.data ??= {};
          textChild.data.escapedChars ??= [];
          for (let i = 0; i < textChild.value.length; i++) {
            textChild.data.escapedChars.push({ offset: i, char: textChild.value[i] });
          }
        }
      }
      return children.length === 1 ? children[0] : children;
    };
  }

  if (m.sourceLiteral) {
    markHandlers.sourceLiteral = (mark: PmMark, _parent: PmNode, children: MdastNodes[]) => {
      const raw = typeof mark.attrs.sourceRaw === 'string' ? mark.attrs.sourceRaw : '';
      if (children.length === 1 && children[0]?.type === 'text') {
        const textChild = children[0] as Text;
        const candidate = raw || textChild.value;
        if (isValidSourceLiteralRaw(candidate, textChild.value)) {
          textChild.data ??= {};
          textChild.data.sourceRaw = candidate;
        }
        return textChild;
      }
      const visibleText = children
        .filter((c): c is Text => c.type === 'text')
        .map((c) => c.value ?? '')
        .join('');
      return {
        type: 'text' as const,
        value: visibleText || raw,
      } as Text;
    };
  }

  return { nodeHandlers, markHandlers };
}

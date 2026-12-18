import {
  SLIDE_ASSET_LIMITS,
  type SlidePreviewDiagnostic,
  SlidePreviewError,
  SlidePreviewFieldSchema,
  type SlidePreviewSource,
  SlidePreviewSourceSchema,
} from '@inkeep/openknowledge-core/slides-preview';
import { parseSync } from '@slidev/parser/core';
import { baseParse, NodeTypes, type TemplateChildNode } from '@vue/compiler-dom';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { parseDocument } from 'yaml';
import { z } from 'zod';

export type DeckSource = SlidePreviewSource;
export interface DeckAdmission {
  admit(input: unknown): Promise<DeckSource>;
  dispose(): void;
}

const commonFields = z.object({
  title: z
    .string()
    .max(500)
    .regex(/^[^<>{}]*$/)
    .optional(),
  description: z
    .string()
    .max(1000)
    .regex(/^[^<>{}]*$/)
    .optional(),
  layout: z.enum(['default', 'center', 'cover', 'two-cols', 'quote', 'end']).optional(),
  class: z
    .string()
    .max(500)
    .regex(/^[a-zA-Z0-9_\s:./%-]*$/)
    .optional(),
  transition: z
    .enum(['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down'])
    .optional(),
  hide: z.boolean().optional(),
});
const HeadSchema = commonFields
  .extend({
    slides: z.literal(true),
    theme: z.enum(['default', 'none']).optional(),
    tags: z.array(z.string().max(100)).max(32).optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();
const SlideSchema = commonFields.strict();

class DeckAdmissionError extends SlidePreviewError {
  readonly code: 'frontmatter' | 'syntax' | 'asset' | 'limit';
  readonly line: number | undefined;
  readonly column: number | undefined;
  constructor(
    code: DeckAdmissionError['code'],
    line?: number,
    column = line === undefined ? undefined : 1,
    field?: string,
  ) {
    const parsedField = SlidePreviewFieldSchema.safeParse(field);
    super(
      {
        code,
        ...(line === undefined ? {} : { line, column }),
        ...(code === 'frontmatter' && parsedField.success ? { field: parsedField.data } : {}),
      },
      false,
    );
    this.message = `Slide preview refused: ${code}`;
    this.code = code;
    this.line = line;
    this.column = column;
  }
}

function yamlValue(text: string, line: number): unknown {
  const document = parseDocument(text, { uniqueKeys: true });
  try {
    if (document.errors.length > 0) throw new DeckAdmissionError('frontmatter', line);
    return document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new DeckAdmissionError('frontmatter', line);
  }
}

export function deckPreset(content: string): 'default' | 'none' {
  const slide = parseSync(content, 'slides.md', { noParseYAML: true }).slides[0];
  const head = HeadSchema.parse(yamlValue(slide.frontmatterRaw ?? '', 1));
  return head.theme ?? 'default';
}

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  lang?: string | null;
  meta?: string | null;
  identifier?: string;
  children?: MarkdownNode[];
  position?: {
    start: { line: number; column: number; offset?: number };
    end: { offset?: number };
  };
};
// WARN: FENCE_LANGUAGES and FENCE_RANGES in packages/slidev-toolchain/runner/compile-gate.mjs must admit the same fence languages and ranges as this check.
const languages = new Set([
  '',
  'text',
  'plaintext',
  'js',
  'javascript',
  'ts',
  'typescript',
  'jsx',
  'tsx',
  'html',
  'css',
  'json',
  'yaml',
  'yml',
  'md',
  'markdown',
  'bash',
  'shell',
  'sh',
  'sql',
  'python',
  'py',
  'rust',
  'rs',
  'go',
  'java',
  'cpp',
  'c',
  'csharp',
  'cs',
  'diff',
  'mermaid',
]);
function validateVue(nodes: TemplateChildNode[], line: number): void {
  for (const node of nodes) {
    const location = line + node.loc.start.line - 1;
    if (node.type === NodeTypes.INTERPOLATION)
      throw new DeckAdmissionError('syntax', location, node.loc.start.column);
    if (node.type !== NodeTypes.ELEMENT) continue;
    if (
      !['v-click', 'v-clicks', 'v-after'].includes(node.tag) ||
      node.props.some(
        (prop) =>
          prop.type !== NodeTypes.ATTRIBUTE ||
          !['at', 'depth', 'every'].includes(prop.name) ||
          !prop.value ||
          !/^\d+$/.test(prop.value.content) ||
          !z.coerce.number().int().min(1).max(256).safeParse(prop.value.content).success,
      )
    )
      throw new DeckAdmissionError('syntax', location, node.loc.start.column);
    validateVue(node.children, line);
  }
}
function containsHtmlTag(value: string): boolean {
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf('<', cursor);
    if (start === -1) return false;
    let name = start + 1;
    if (value[name] === '/') name++;
    const code = value.charCodeAt(name);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
      return value.indexOf('>', name + 1) !== -1;
    cursor = start + 1;
  }
  return false;
}
function usesMermaidElk(value: string): boolean {
  const flowchart = 'flowchart-elk';
  let prefix = 0;
  let tail = '';
  let assignment = 'idle';
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const character = String.fromCharCode(code >= 65 && code <= 90 ? code + 32 : code);
    const whitespace = /\s/.test(character);
    const word = /[a-z0-9_]/.test(character);
    if (prefix === flowchart.length) {
      if (!word) return true;
      prefix = -1;
    }
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029) prefix = 0;
    else if (prefix === 0 && whitespace) {
      prefix = 0;
    } else if (prefix >= 0) prefix = character === flowchart[prefix] ? prefix + 1 : -1;

    switch (assignment) {
      case 'after-key':
        if (character === '"' || character === "'" || whitespace) assignment = 'colon';
        else assignment = character === ':' ? 'value' : 'idle';
        break;
      case 'colon':
        if (character === ':') assignment = 'value';
        else if (!whitespace) assignment = 'idle';
        break;
      case 'value':
        if (character === '"' || character === "'") assignment = 'e';
        else if (character === 'e') assignment = 'l';
        else if (!whitespace) assignment = 'idle';
        break;
      case 'e':
        assignment = character === 'e' ? 'l' : 'idle';
        break;
      case 'l':
        assignment = character === 'l' ? 'k' : 'idle';
        break;
      case 'k':
        assignment = character === 'k' ? 'boundary' : 'idle';
        break;
      case 'boundary':
        if (!word) return true;
        assignment = 'idle';
        break;
    }
    tail = (tail + character).slice(-15);
    if (tail.endsWith('layout') || tail.endsWith('defaultrenderer') || tail.endsWith('algorithm'))
      assignment = 'after-key';
  }
  return prefix === flowchart.length || assignment === 'boundary';
}
function validateBody(content: string, line: number, references: Set<string>): void {
  const tree: MarkdownNode = markdown.parse(content);
  const definitions = new Map<string, string>();
  const define = (node: MarkdownNode) => {
    if (
      node.type === 'definition' &&
      node.identifier &&
      node.url &&
      !definitions.has(node.identifier)
    )
      definitions.set(node.identifier, node.url);
    for (const child of node.children ?? []) define(child);
  };
  define(tree);
  const html: string[] = [];
  let htmlLines = 1;
  let htmlColumn = 0;
  const appendHtml = (line: number, column: number, value: string) => {
    if (line > htmlLines) {
      html.push('\n'.repeat(line - htmlLines));
      htmlLines = line;
      htmlColumn = 0;
    }
    const text = ' '.repeat(Math.max(0, column - 1 - htmlColumn)) + value;
    html.push(text);
    const lastBreak = text.lastIndexOf('\n');
    if (lastBreak === -1) {
      htmlColumn += text.length;
      return;
    }
    htmlLines += text.split('\n').length - 1;
    htmlColumn = text.length - lastBreak - 1;
  };
  const checkText = (text: string, location: number) => {
    const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    try {
      validateVue(baseParse(escaped).children, location);
    } catch (error) {
      if (error instanceof DeckAdmissionError) throw error;
      throw new DeckAdmissionError('syntax', location);
    }
  };
  const visit = (node: MarkdownNode) => {
    const location = line + (node.position?.start.line ?? 1) - 1;
    if (node.type === 'inlineMath' || node.type === 'math') {
      const span = content.slice(node.position?.start.offset, node.position?.end.offset);
      const singleLineBlock =
        node.position?.start.column === 1 &&
        /^\$\$[^\n]*\$\$$/.test(span) &&
        /^[ \t]*(?:\n|$)/.test(content.slice(node.position.end.offset));
      if (
        node.position?.start.offset === undefined ||
        node.position?.end.offset === undefined ||
        node.meta ||
        (node.type === 'inlineMath' &&
          !singleLineBlock &&
          !/^\$[^$\s][\s\S]*[^$\s]\$$/.test(span) &&
          !/^\$[^$\s]\$$/.test(span)) ||
        (node.type === 'inlineMath' &&
          !singleLineBlock &&
          /^\d/.test(content.slice(node.position.end.offset))) ||
        containsHtmlTag(node.value ?? '')
      )
        throw new DeckAdmissionError('syntax', location);
      checkText(node.value ?? '', location);
      return;
    }
    if (node.type === 'code') {
      if (
        !languages.has(node.lang ?? '') ||
        (node.lang === 'mermaid' && node.meta) ||
        (node.lang === 'mermaid' && usesMermaidElk(node.value ?? '')) ||
        (node.meta && !/^\{(?:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*|all|none)\}$/.test(node.meta.trim()))
      )
        throw new DeckAdmissionError('syntax', location);
      return;
    }
    if (node.type === 'html') {
      appendHtml(
        node.position?.start.line ?? 1,
        node.position?.start.column ?? 1,
        node.value ?? '',
      );
    } else if (node.type === 'text') {
      if (node.value?.split('\n').some((value) => value.trimStart().startsWith('<<<')))
        throw new DeckAdmissionError('syntax', location);
      checkText(node.value ?? '', location);
    } else if (node.type === 'image' || node.type === 'imageReference') {
      if (!references.has(node.url ?? definitions.get(node.identifier ?? '') ?? ''))
        throw new DeckAdmissionError('asset', location);
    } else if (node.type === 'link' || node.type === 'linkReference') {
      const href = node.url ?? definitions.get(node.identifier ?? '') ?? '';
      let url: URL;
      try {
        url = new URL(href, 'https://slides.invalid');
      } catch {
        throw new DeckAdmissionError('syntax', location);
      }
      if (!['https:', 'http:', 'mailto:'].includes(url.protocol))
        throw new DeckAdmissionError('syntax', location);
    } else if (
      ![
        'root',
        'paragraph',
        'heading',
        'thematicBreak',
        'blockquote',
        'list',
        'listItem',
        'emphasis',
        'strong',
        'inlineCode',
        'break',
        'definition',
        'table',
        'tableRow',
        'tableCell',
      ].includes(node.type)
    ) {
      throw new DeckAdmissionError('syntax', location);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  try {
    validateVue(baseParse(html.join('')).children, line);
  } catch (error) {
    if (error instanceof DeckAdmissionError) throw error;
    throw new DeckAdmissionError('syntax', line);
  }
}
export function admitDeckEnvelope(input: unknown): DeckSource {
  const source = SlidePreviewSourceSchema.parse(input);
  const paths = new Set(source.assets.map((asset) => asset.path));
  if (paths.size !== source.assets.length) throw new DeckAdmissionError('asset');
  const total = source.assets.reduce((sum, asset) => {
    const size = Buffer.byteLength(asset.base64, 'base64');
    if (size > SLIDE_ASSET_LIMITS.bytes) throw new DeckAdmissionError('limit');
    return sum + size;
  }, 0);
  if (total > SLIDE_ASSET_LIMITS.totalBytes) throw new DeckAdmissionError('limit');
  return source;
}

export function deckReferences(source: DeckSource): string[] {
  return [...new Set(source.assets.flatMap((asset) => [asset.path, ...asset.references]))];
}

export function admitDeckContent(content: string, deckReferences: Iterable<string>): void {
  const references = new Set(deckReferences);
  if (!content.startsWith('---\n') && !content.startsWith('---\r\n'))
    throw new DeckAdmissionError('frontmatter', 1);
  const parsed = parseSync(content, 'slides.md', { noParseYAML: true });
  if (parsed.slides.length === 0 || parsed.slides.length > 256)
    throw new DeckAdmissionError('limit');
  for (const slide of parsed.slides) {
    const schema = slide.index === 0 ? HeadSchema : SlideSchema;
    const result = schema.safeParse(yamlValue(slide.frontmatterRaw ?? '', slide.start + 1) ?? {});
    if (!result.success) {
      const issue = result.error.issues[0];
      const field = issue?.code === 'unrecognized_keys' ? issue.keys[0] : issue?.path[0];
      throw new DeckAdmissionError(
        'frontmatter',
        slide.start + 1,
        1,
        typeof field === 'string' ? field : undefined,
      );
    }
    const offset = slide.raw.indexOf(slide.contentRaw);
    const bodyLine = slide.start + slide.raw.slice(0, Math.max(0, offset)).split('\n').length;
    validateBody(slide.content, bodyLine, references);
    if (slide.note) validateBody(slide.note, slide.start + 1, references);
  }
}

export function admitDeck(input: unknown): DeckSource {
  const source = admitDeckEnvelope(input);
  admitDeckContent(source.content, deckReferences(source));
  return source;
}

export function deckAdmissionError(
  diagnostic: SlidePreviewDiagnostic,
  retryable: boolean,
): SlidePreviewError {
  const { code, line, column, field } = diagnostic;
  return code === 'frontmatter' || code === 'syntax' || code === 'asset' || code === 'limit'
    ? new DeckAdmissionError(code, line, column, field)
    : new SlidePreviewError(diagnostic, retryable);
}

export function compiledSlideRefusal(content: string, sourceIndex: number): SlidePreviewError {
  const slide = parseSync(content, 'slides.md', { noParseYAML: true }).slides[sourceIndex];
  return new DeckAdmissionError('syntax', slide.start + 1);
}

export const inProcessDeckAdmission: DeckAdmission = {
  admit: async (input) => admitDeck(input),
  dispose: () => undefined,
};

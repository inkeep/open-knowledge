import {
  isExternalHref,
  maskNonRenderingContextLines,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import { parseMarkdownReferences } from '@inkeep/openknowledge-core/markdown';
import { inlineCodeEndScanner } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import {
  type HtmlImgMatch,
  htmlImgScanner,
  type MarkdownLinkMatch,
  markdownLinkScanner,
  readWikiLinkAt,
  type WikiLinkMatch,
} from './link-syntax.ts';

type OccurrenceRole = 'link' | 'image';

export type OccurrenceSourceForm =
  | 'markdown-inline'
  | 'markdown-reference'
  | 'html-img'
  | 'wiki-link'
  | 'wiki-embed';

interface SourceRange {
  start: number;
  end: number;
}

interface ReferenceDefinition {
  label: string;
  href: string;
  hrefRaw: string;
  repairRange: SourceRange;
  line: number;
}

interface ReferenceUseDetail {
  label: string;
  kind: 'full' | 'collapsed' | 'shortcut';
  definition: ReferenceDefinition;
}

export interface LocalTargetOccurrence {
  role: OccurrenceRole;
  sourceForm: OccurrenceSourceForm;
  href: string;
  range: SourceRange;
  line: number;
  column: number;
  reference?: ReferenceUseDetail;
}

interface BodyLine {
  text: string;
  start: number;
}

interface ReferenceUse {
  role: OccurrenceRole;
  kind: ReferenceUseDetail['kind'];
  end: number;
  definition: ReferenceDefinition;
}

interface DefinitionSite {
  definition: ReferenceDefinition;
  row: number;
  column: number;
}

interface ReferenceDocument {
  uses: Map<number, Map<number, ReferenceUse>>;
  definitionLines: Set<number>;
  destinations: Map<number, DefinitionSite>;
  linkHrefs: Set<string>;
}

function isLocalTargetCandidateHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#')) return false;
  return !isExternalHref(trimmed);
}

function splitLinesWithOffsets(body: string): BodyLine[] {
  const lines: BodyLine[] = [];
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\n') {
      lines.push({ text: body.slice(start, i), start });
      start = i + 1;
    } else if (ch === '\r') {
      lines.push({ text: body.slice(start, i), start });
      if (body[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  lines.push({ text: body.slice(start), start });
  return lines;
}

function countLineTerminators(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      count += 1;
    } else if (text[i] === '\r') {
      count += 1;
      if (text[i + 1] === '\n') i += 1;
    }
  }
  return count;
}

interface ScanContext {
  lineOffset: number;
  lineNumber: number;
  uses: ReadonlyMap<number, ReferenceUse> | undefined;
  out: LocalTargetOccurrence[];
}

function pushOccurrence(
  ctx: ScanContext,
  fields: Omit<LocalTargetOccurrence, 'range' | 'line' | 'column'> & {
    startCol: number;
    endCol: number;
  },
): void {
  const { startCol, endCol, ...rest } = fields;
  ctx.out.push({
    ...rest,
    range: { start: ctx.lineOffset + startCol, end: ctx.lineOffset + endCol },
    line: ctx.lineNumber,
    column: startCol,
  });
}

function emitWiki(ctx: ScanContext, match: WikiLinkMatch, startCol: number): void {
  if (!isLocalTargetCandidateHref(match.target)) return;
  pushOccurrence(ctx, {
    role: match.embed ? 'image' : 'link',
    sourceForm: match.embed ? 'wiki-embed' : 'wiki-link',
    href: match.target,
    startCol,
    endCol: match.end,
  });
}

function emitHtmlImg(ctx: ScanContext, match: HtmlImgMatch, startCol: number): void {
  if (!isLocalTargetCandidateHref(match.src)) return;
  pushOccurrence(ctx, {
    role: 'image',
    sourceForm: 'html-img',
    href: match.src,
    startCol,
    endCol: match.end,
  });
}

function emitInline(ctx: ScanContext, match: MarkdownLinkMatch): void {
  if (!isLocalTargetCandidateHref(match.href)) return;
  pushOccurrence(ctx, {
    role: match.image ? 'image' : 'link',
    sourceForm: 'markdown-inline',
    href: match.href,
    startCol: match.start,
    endCol: match.end,
  });
}

function scanLine(ctx: ScanContext, line: string): void {
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses: ctx.uses });
  const nestedLabelLinkAt = markdownLinkScanner(line, { nestedBracketLabels: true });
  const htmlImgAt = htmlImgScanner(line);
  const inlineCodeEndAt = inlineCodeEndScanner(line);
  let idx = 0;
  while (idx < line.length) {
    const ch = line[idx];

    if (ch === '\\') {
      idx += 2;
      continue;
    }

    if (ch === '`') {
      const next = inlineCodeEndAt(idx);
      if (next !== null) {
        idx = next;
        continue;
      }
    }

    if (ch === '<') {
      const img = htmlImgAt(idx);
      if (img) {
        emitHtmlImg(ctx, img, idx);
        idx = img.end;
        continue;
      }
    }

    const use = ctx.uses?.get(idx);
    if (use) {
      const { definition } = use;
      if (isLocalTargetCandidateHref(definition.href))
        pushOccurrence(ctx, {
          role: use.role,
          sourceForm: 'markdown-reference',
          href: definition.href,
          startCol: idx,
          endCol: use.end,
          reference: { label: definition.label, kind: use.kind, definition },
        });
      idx = use.end;
      continue;
    }

    if (ch === '!' && line[idx + 1] === '[' && line[idx + 2] === '[') {
      const wiki = readWikiLinkAt(line, idx);
      if (wiki) {
        emitWiki(ctx, wiki, idx);
        idx = wiki.end;
      } else {
        idx += 1;
      }
      continue;
    }

    if (ch === '[' && line[idx + 1] === '[') {
      const wiki = readWikiLinkAt(line, idx);
      if (wiki) {
        emitWiki(ctx, wiki, idx);
        idx = wiki.end;
      } else {
        const inline = markdownLinkAt(idx);
        if (inline) emitInline(ctx, inline);
        idx = inline?.end ?? idx + 1;
      }
      continue;
    }

    if (ch === '!' && line[idx + 1] === '[') {
      const inline = markdownLinkAt(idx);
      if (inline?.image) {
        emitInline(ctx, inline);
        idx = inline.end;
        continue;
      }
    }

    if (ch === '[') {
      const innerImage = markdownLinkAt(idx + 1);
      const outerLink = innerImage?.image ? nestedLabelLinkAt(idx) : null;
      if (
        innerImage?.image === true &&
        outerLink?.image === false &&
        outerLink.end > innerImage.end &&
        line[innerImage.end] === ']'
      ) {
        emitInline(ctx, outerLink);
        emitInline(ctx, innerImage);
        idx = outerLink.end;
        continue;
      }

      const inline = markdownLinkAt(idx);
      if (inline && !inline.image) {
        emitInline(ctx, inline);
        idx = inline.end;
        continue;
      }
    }

    idx += 1;
  }
}

function mayHaveReferenceDefinition(sourceLines: BodyLine[], maskedLines: BodyLine[]): boolean {
  let inLabel = false;
  for (const [row, { text }] of sourceLines.entries()) {
    if (/^[ \t>]*$/.test(text)) {
      inLabel = false;
      continue;
    }
    let from = 0;
    if (!inLabel) {
      const opener = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*\[/.exec(maskedLines[row].text);
      if (!opener) continue;
      from = opener[0].length;
      inLabel = true;
    }
    if (text.includes(']:', from)) return true;
  }
  return false;
}

export function markdownReferences(markdown: string): ReferenceDocument | undefined {
  if (!markdown.includes(']:')) return undefined;
  const { frontmatter, body } = stripFrontmatter(markdown);
  const sourceLines = splitLinesWithOffsets(body);
  const lines = maskNonRenderingContextLines(sourceLines);
  if (!mayHaveReferenceDefinition(sourceLines, lines)) return undefined;
  const lineOffset = countLineTerminators(frontmatter);
  const parsed = parseMarkdownReferences(body);
  const definitions = new Map<string, DefinitionSite>();
  const definitionLines = new Set<number>();
  for (const { node, start, end, row: destinationRow, column } of parsed.definitions) {
    if (!node.position) continue;
    const row = node.position.start.line - 1;
    const header = lines[row]?.text;
    if (header?.[node.position.start.column - 1] !== '[') continue;
    for (let i = row; i < node.position.end.line; i++) definitionLines.add(lineOffset + i);
    const key = node.identifier;
    if (definitions.has(key)) continue;
    const hrefRaw = body.slice(start, end);
    definitions.set(key, {
      definition: {
        label: key.toLowerCase(),
        href: node.url,
        hrefRaw,
        line: lineOffset + row,
        repairRange: { start: frontmatter.length + start, end: frontmatter.length + end },
      },
      row: lineOffset + destinationRow,
      column,
    });
  }

  const uses: ReferenceDocument['uses'] = new Map();
  const destinations: ReferenceDocument['destinations'] = new Map();
  const linkHrefs = new Set<string>();
  for (const node of parsed.uses) {
    const site = definitions.get(node.identifier);
    if (site && node.type === 'linkReference') linkHrefs.add(site.definition.href);
    const pos = node.position;
    if (!site || !pos || pos.start.line !== pos.end.line) continue;
    const row = pos.start.line - 1;
    const column = pos.start.column - 1;
    const text = lines[row]?.text;
    const image = node.type === 'imageReference';
    if (
      !text?.startsWith(image ? '![' : '[', column) ||
      /^(?: {4}|\t)/.test(sourceLines[row]?.text ?? '')
    )
      continue;
    const useRow = row + lineOffset;
    let onLine = uses.get(useRow);
    if (!onLine) {
      onLine = new Map();
      uses.set(useRow, onLine);
    }
    onLine.set(column, {
      role: image ? 'image' : 'link',
      kind: node.referenceType,
      end: pos.end.column - 1,
      definition: site.definition,
    });
    if (!image) destinations.set(site.row, site);
  }
  return { uses, definitionLines, destinations, linkHrefs };
}

export function extractLocalTargetOccurrences(
  markdown: string,
  references = markdownReferences(markdown),
): LocalTargetOccurrence[] {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const bodyOffset = frontmatter.length;
  const lineNumberOffset = countLineTerminators(frontmatter);
  const sourceLines = splitLinesWithOffsets(body);
  const lines = maskNonRenderingContextLines(sourceLines);

  const out: LocalTargetOccurrence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { text, start } = lines[i] as BodyLine;
    if (references?.definitionLines.has(lineNumberOffset + i)) continue;
    if (/^(?: {4}|\t)/.test(sourceLines[i]?.text ?? '')) continue;
    scanLine(
      {
        lineOffset: bodyOffset + start,
        lineNumber: lineNumberOffset + i,
        uses: references?.uses.get(lineNumberOffset + i),
        out,
      },
      text,
    );
  }
  return out;
}

import {
  addsBlankLines,
  isRepresentationAttribute,
  type MarkdownManager,
  normalizeBridge,
  prependFrontmatter,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { mdManager } from './md-manager.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('store-baseline');

interface BaselineParse {
  readonly documentName: string;
  readonly mdManager?: Pick<MarkdownManager, 'parseWithFallback' | 'serialize'>;
  readonly parseOptions?: Parameters<MarkdownManager['parseWithFallback']>[1];
}

function normalizedSourceForm(rawYText: string): string {
  const { frontmatter, body } = stripFrontmatter(rawYText);
  return normalizeBridge(prependFrontmatter(frontmatter, body));
}

function canonicalForm(baseline: string, canonical: BaselineParse): string | null {
  const manager = canonical.mdManager ?? mdManager;
  try {
    const { frontmatter, body } = stripFrontmatter(baseline);
    const canonicalBody = manager.serialize(
      manager.parseWithFallback(body, canonical.parseOptions),
    );
    return normalizeBridge(prependFrontmatter(frontmatter, canonicalBody));
  } catch (err) {
    log.debug(
      { err, documentName: canonical.documentName },
      '[store-baseline] the canonical baseline failed; the baseline is treated as not kept',
    );
    return null;
  }
}

export function storeKeepsBaseline(
  baseline: string,
  source: string,
  canonical?: BaselineParse,
): boolean {
  const { frontmatter, body } = stripFrontmatter(source);
  const markdown = prependFrontmatter(frontmatter, body);
  const normalized = normalizedSourceForm(source);
  if (normalized === normalizeBridge(baseline) && !addsBlankLines(baseline, markdown)) return true;
  return canonical !== undefined && canonicalForm(baseline, canonical) === normalized;
}

interface RenderedMark {
  readonly type: string;
  readonly attrs: Record<string, unknown>;
}

type RenderedShape =
  | { readonly kind: 'text'; text: string; readonly marks: readonly RenderedMark[] }
  | {
      readonly kind: 'node';
      readonly type: string | undefined;
      readonly attrs: Record<string, unknown>;
      readonly marks: readonly RenderedMark[];
      readonly content: readonly RenderedShape[];
    };

function renderedAttrs(
  type: string | undefined,
  attrs: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(attrs ?? {}).filter(([name]) => !isRepresentationAttribute(type, name)),
  );
}

function renderedShape(node: JSONContent): RenderedShape {
  const marks = (node.marks ?? []).map((mark) => ({
    type: mark.type,
    attrs: renderedAttrs(undefined, mark.attrs),
  }));
  if (node.type === 'text') return { kind: 'text', text: node.text ?? '', marks };
  const content: RenderedShape[] = [];
  for (const child of node.content ?? []) {
    const next = renderedShape(child);
    const last = content.at(-1);
    if (
      next.kind === 'text' &&
      last?.kind === 'text' &&
      JSON.stringify(last.marks) === JSON.stringify(next.marks)
    )
      last.text += next.text;
    else content.push(next);
  }
  return {
    kind: 'node',
    type: node.type,
    attrs: renderedAttrs(node.type, node.attrs),
    marks,
    content,
  };
}

export function sourceRendersAsBaseline(
  baseline: string,
  source: string,
  parse: BaselineParse,
): boolean {
  if (source === baseline) return true;
  const manager = parse.mdManager ?? mdManager;
  const base = stripFrontmatter(baseline);
  const next = stripFrontmatter(source);
  if (base.frontmatter !== next.frontmatter) return false;
  try {
    return (
      JSON.stringify(renderedShape(manager.parseWithFallback(base.body, parse.parseOptions))) ===
      JSON.stringify(renderedShape(manager.parseWithFallback(next.body, parse.parseOptions)))
    );
  } catch (err) {
    log.debug(
      { err, documentName: parse.documentName },
      '[store-baseline] the rendered comparison failed; the source is treated as edited',
    );
    return false;
  }
}

import type { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Node as PmNode } from '@tiptap/pm/model';

type MdastRoot = ReturnType<MarkdownManager['parseToMdast']>;

interface MdastLike {
  type: string;
  value?: unknown;
  data?: { sourceDelimiter?: unknown };
  position?: unknown;
  children?: MdastLike[];
}

interface MathSite {
  block: number;
  offset: number;
  formula: string;
}

export function markClipboardFormula(
  span: HTMLSpanElement,
  formula: string,
  sourceDelimiter: '$',
  language: string | null,
): void {
  span.setAttribute('data-math-inline', '');
  span.setAttribute('data-formula', formula);
  span.setAttribute('data-source-delimiter', sourceDelimiter);
  if (language) span.setAttribute('data-language', language);
}

function delimiterOf(value: unknown): string {
  return typeof value === 'string' && /^\$+$/.test(value) ? value : '$$';
}

function mathSites(doc: PmNode): MathSite[] {
  const sites: MathSite[] = [];
  let block = -1;
  doc.descendants((node) => {
    if (!node.isTextblock) return true;
    block += 1;
    let offset = 0;
    node.descendants((inline) => {
      if (inline.type.name === 'mathInline') {
        const formula = String(inline.attrs.formula);
        sites.push({ block, offset, formula });
        offset += formula.length + 2 * delimiterOf(inline.attrs.sourceDelimiter).length;
        return false;
      }
      if (inline.isText) offset += inline.textContent.length;
      else if (inline.isLeaf) offset += 1;
      return true;
    });
    return false;
  });
  return sites;
}

function siteKey(site: MathSite): string {
  return `${site.block}:${site.offset}:${site.formula}`;
}

function inlineMathSlots(root: MdastLike): { parent: MdastLike[]; index: number }[] {
  const slots: { parent: MdastLike[]; index: number }[] = [];
  const walk = (node: MdastLike) => {
    const children = node.children;
    if (!children) return;
    children.forEach((child, index) => {
      if (child.type === 'inlineMath') slots.push({ parent: children, index });
      else walk(child);
    });
  };
  walk(root);
  return slots;
}

export function copiedFormulaMdast(
  copied: PmNode,
  markdown: string,
  mdManager: MarkdownManager,
): MdastRoot {
  const tree = mdManager.parseToMdast(markdown);
  const reparsed = mathSites(copied.type.schema.nodeFromJSON(mdManager.parse(markdown)));
  const copiedKeys = new Set(mathSites(copied).map(siteKey));
  const slots = inlineMathSlots(tree as MdastLike);
  const aligned = slots.length === reparsed.length;
  slots.forEach(({ parent, index }, i) => {
    const site = reparsed[i];
    if (aligned && site && copiedKeys.has(siteKey(site))) return;
    const node = parent[index];
    const delimiter = delimiterOf(node.data?.sourceDelimiter);
    parent[index] = {
      type: 'text',
      value: `${delimiter}${String(node.value)}${delimiter}`,
      position: node.position,
    };
  });
  return tree;
}

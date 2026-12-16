import type { Nodes, Parent, PhrasingContent, Root, Text } from 'mdast';
import type { MdxJsxTextElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import type { MarkMdast } from './mdast-augmentation.ts';
import { SKIP, visitMdast } from './mdast-visit.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
  isEscapeDerivedRun,
  sliceTextWithProvenance,
} from './promoter-position.ts';

const WHITESPACE_RE = /\s/;

function highlightMatches(
  value: string,
  escaped: ReadonlySet<number> | null,
): { start: number; end: number }[] {
  const matches: { start: number; end: number }[] = [];
  let closer = -1;
  let lineEnd = -1;
  for (let start = value.indexOf('=='); start !== -1; ) {
    let next = start + 1;
    const first = value.charAt(start + 2);
    if (value[start - 1] !== '=' && first !== '' && !WHITESPACE_RE.test(first)) {
      if (closer < start + 3) closer = highlightCloserFrom(value, start + 3);
      if (lineEnd < start + 2) lineEnd = lineEndFrom(value, start + 2);
      if (closer < lineEnd) {
        const end = closer + 2;
        if (!isEscapeDerivedRun(escaped, start, 2) && !isEscapeDerivedRun(escaped, closer, 2)) {
          next = end;
          matches.push({ start, end });
        }
      }
    }
    start = value.indexOf('==', next);
  }
  return matches;
}

function highlightCloserFrom(value: string, from: number): number {
  for (let at = value.indexOf('==', from); at !== -1; at = value.indexOf('==', at + 1)) {
    const last = value[at - 1];
    if (last !== '=' && !WHITESPACE_RE.test(last) && value[at + 2] !== '=') return at;
  }
  return Number.POSITIVE_INFINITY;
}

function lineEndFrom(value: string, from: number): number {
  const at = value.indexOf('\n', from);
  return at === -1 ? Number.POSITIVE_INFINITY : at;
}

type FlankableInline =
  | { type: 'strong'; children: PhrasingContent[] }
  | { type: 'emphasis'; children: PhrasingContent[] }
  | { type: 'delete'; children: PhrasingContent[] }
  | { type: 'inlineCode'; value: string };

function isFlankableInline(node: PhrasingContent): node is FlankableInline {
  return (
    node.type === 'strong' ||
    node.type === 'emphasis' ||
    node.type === 'delete' ||
    node.type === 'inlineCode'
  );
}

function getFirstChar(node: PhrasingContent): string | null {
  if (node.type === 'text') return node.value.length > 0 ? node.value.charAt(0) : null;
  if (node.type === 'inlineCode') return node.value.length > 0 ? node.value.charAt(0) : null;
  if ('children' in node && Array.isArray(node.children) && node.children.length > 0) {
    return getFirstChar(node.children[0] as PhrasingContent);
  }
  return null;
}

function getLastChar(node: PhrasingContent): string | null {
  if (node.type === 'text') return node.value.length > 0 ? node.value.slice(-1) : null;
  if (node.type === 'inlineCode') return node.value.length > 0 ? node.value.slice(-1) : null;
  if ('children' in node && Array.isArray(node.children) && node.children.length > 0) {
    const arr = node.children as PhrasingContent[];
    return getLastChar(arr[arr.length - 1]);
  }
  return null;
}

function promoteCrossChildren(parent: Parent, source: string): void {
  const children = parent.children as PhrasingContent[];
  if (!children.some((child) => child.type === 'text' && child.value.includes('=='))) return;
  const escapeSets = new Map<Text, ReadonlySet<number> | null>();
  const escapesOf = (node: Text): ReadonlySet<number> | null => {
    const cached = escapeSets.get(node);
    if (cached !== undefined) return cached;
    const set = escapedValueOffsets(node);
    escapeSets.set(node, set);
    return set;
  };
  let siblingsWithoutCloserEnd = -1;
  let outerI = 0;
  while (outerI < children.length) {
    const openChild = children[outerI];
    if (openChild.type !== 'text') {
      outerI++;
      continue;
    }

    const openValue = openChild.value;
    let openPos = -1;
    for (let n = 0; n <= openValue.length - 2; n++) {
      if (openValue.charCodeAt(n) !== 61 || openValue.charCodeAt(n + 1) !== 61) continue;
      if (n > 0 && openValue.charCodeAt(n - 1) === 61) continue;
      if (isEscapeDerivedRun(escapesOf(openChild), n, 2)) continue;
      let charAfter: string | null;
      if (n + 2 < openValue.length) {
        charAfter = openValue.charAt(n + 2);
      } else {
        const next = children[outerI + 1];
        if (!next) continue;
        charAfter = getFirstChar(next);
      }
      if (charAfter === null || /\s/.test(charAfter)) continue;
      openPos = n;
      break;
    }
    if (openPos === -1) {
      outerI++;
      continue;
    }

    let closeChildIdx = -1;
    let closePos = -1;
    let bodyCrossesInline = false;

    for (let n2 = openPos + 3; n2 <= openValue.length - 2; n2++) {
      if (openValue.charCodeAt(n2) !== 61 || openValue.charCodeAt(n2 + 1) !== 61) continue;
      if (isEscapeDerivedRun(escapesOf(openChild), n2, 2)) continue;
      const before = openValue.charAt(n2 - 1);
      if (/[\s=]/.test(before)) continue;
      let after: string | null;
      if (n2 + 2 < openValue.length) {
        after = openValue.charAt(n2 + 2);
      } else {
        const next = children[outerI + 1];
        after = next ? (next.type === 'text' ? (next.value[0] ?? null) : getFirstChar(next)) : null;
      }
      if (after === '=') continue;
      closeChildIdx = -2;
      break;
    }
    if (closeChildIdx === -2 || outerI < siblingsWithoutCloserEnd) {
      outerI++;
      continue;
    }

    let j = outerI + 1;
    for (; j < children.length; j++) {
      const sib = children[j];
      if (sib.type === 'text') {
        for (let n2 = 0; n2 <= sib.value.length - 2; n2++) {
          if (sib.value.charCodeAt(n2) !== 61 || sib.value.charCodeAt(n2 + 1) !== 61) continue;
          if (isEscapeDerivedRun(escapesOf(sib), n2, 2)) continue;
          let before: string | null;
          if (n2 > 0) {
            before = sib.value.charAt(n2 - 1);
          } else {
            const prev = children[j - 1];
            before = getLastChar(prev);
          }
          if (before === null || /[\s=]/.test(before)) continue;
          let after: string | null;
          if (n2 + 2 < sib.value.length) {
            after = sib.value.charAt(n2 + 2);
          } else {
            const next = children[j + 1];
            after = next
              ? next.type === 'text'
                ? (next.value[0] ?? null)
                : getFirstChar(next)
              : null;
          }
          if (after === '=') continue;
          closeChildIdx = j;
          closePos = n2;
          bodyCrossesInline = true;
          break;
        }
        if (closeChildIdx >= 0) break;
      } else if (isFlankableInline(sib)) {
      } else {
        break;
      }
    }

    if (closeChildIdx < 0) {
      siblingsWithoutCloserEnd = j;
      outerI++;
      continue;
    }

    const closeChild = children[closeChildIdx] as Text;
    const leadValue = openValue.slice(0, openPos);
    const openTrailing = openValue.slice(openPos + 2);
    const closeLeading = closeChild.value.slice(0, closePos);
    const tailValue = closeChild.value.slice(closePos + 2);

    const bodyChildren: PhrasingContent[] = [];
    if (openTrailing.length > 0) {
      bodyChildren.push(sliceTextWithProvenance(source, openChild, openPos + 2, openValue.length));
    }
    for (let k = outerI + 1; k < closeChildIdx; k++) bodyChildren.push(children[k]);
    if (closeLeading.length > 0) {
      bodyChildren.push(sliceTextWithProvenance(source, closeChild, 0, closePos));
    }

    if (!bodyCrossesInline) {
      outerI++;
      continue;
    }

    const markNode: MarkMdast = {
      type: 'mark',
      children: bodyChildren as Nodes[],
    };

    const replacement: PhrasingContent[] = [];
    if (leadValue.length > 0) {
      replacement.push(sliceTextWithProvenance(source, openChild, 0, openPos));
    }
    replacement.push(markNode as unknown as PhrasingContent);
    if (tailValue.length > 0) {
      replacement.push(
        sliceTextWithProvenance(source, closeChild, closePos + 2, closeChild.value.length),
      );
    }

    children.splice(outerI, closeChildIdx - outerI + 1, ...replacement);
    siblingsWithoutCloserEnd = -1;
    outerI += (leadValue.length > 0 ? 1 : 0) + 1;
  }
}

function walkPromote(node: Nodes, source: string): void {
  if ('children' in node && Array.isArray(node.children)) {
    promoteCrossChildren(node as Parent, source);
    for (const child of node.children) {
      walkPromote(child as Nodes, source);
    }
  }
}

export function highlightPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    visitMdast(tree, 'text', (node: Text, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;

      const value = node.value;
      if (value.indexOf('==') === -1) return;

      const matches = highlightMatches(value, escapedValueOffsets(node));
      if (matches.length === 0) return;

      const replacements: PhrasingContent[] = [];
      let cursor = 0;
      for (const { start, end } of matches) {
        if (start > cursor) {
          replacements.push(sliceTextWithProvenance(source, node, cursor, start));
        }
        const innerText = sliceTextWithProvenance(source, node, start + 2, end - 2);
        const markNode: MarkMdast = {
          type: 'mark',
          children: [innerText],
        };
        const markPos = deriveFragmentPosition(source, node, start, end);
        if (markPos) markNode.position = markPos;
        replacements.push(markNode as unknown as PhrasingContent);
        cursor = end;
      }
      if (cursor < value.length) {
        replacements.push(sliceTextWithProvenance(source, node, cursor, value.length));
      }

      const arr = (parent as { children: PhrasingContent[] }).children;
      arr.splice(index, 1, ...replacements);
      return [SKIP, index + replacements.length];
    });

    walkPromote(tree, source);

    visitMdast(tree, 'mdxJsxTextElement', (node: MdxJsxTextElement, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;
      if (node.name !== 'mark') return;

      const markNode: MarkMdast = {
        type: 'mark',
        children: (node.children as Nodes[]) ?? [],
      };

      const arr = (parent as Parent).children;
      arr.splice(index, 1, markNode as unknown as (typeof arr)[number]);
      return index + 1;
    });
  };
}

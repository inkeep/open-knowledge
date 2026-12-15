import {
  classifyMarkdownHref,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import type { JSONContent } from '@tiptap/core';
import { getSharedMarkdownManager } from './utils/md-singleton';

export interface SavedReference {
  target: string | null;
  text: string | null;
}

interface SavedRun extends SavedReference {
  href: string | null;
}

export function savedReferences(markdown: string, fromDocName: string): SavedReference[] {
  const blocks = getSharedMarkdownManager().parse(markdown).content ?? [];
  const nodes = blocks.flatMap((block) =>
    block.type === 'paragraph' ? (block.content ?? []) : [block],
  );
  const runs: SavedRun[] = [];
  for (const node of nodes) {
    const run = savedRun(node, fromDocName);
    const previous = runs.at(-1);
    if (previous?.text != null && run.text !== null && previous.href === run.href) {
      previous.text += run.text;
    } else {
      runs.push(run);
    }
  }
  return runs.map(({ target, text }) => ({ target, text }));
}

function savedRun(node: JSONContent, fromDocName: string): SavedRun {
  if (node.type === 'wikiLink') return { href: null, target: node.attrs?.target, text: null };
  if (node.type === 'jsxComponent') {
    const props = node.attrs?.props ?? {};
    if (node.attrs?.componentName === 'WikiEmbedFile') {
      return { href: null, target: props.target, text: null };
    }
    return { href: null, target: assetTarget(props.src ?? '', fromDocName), text: null };
  }
  const href = node.marks?.find((mark) => mark.type === 'link')?.attrs?.href;
  if (typeof href !== 'string') return { href: null, target: null, text: node.text ?? '' };
  const classified = classifyMarkdownHref(href, fromDocName);
  const target = classified?.kind === 'doc' ? classified.docName : assetTarget(href, fromDocName);
  return { href, target, text: node.text ?? '' };
}

function assetTarget(href: string, fromDocName: string): string | null {
  return resolveAssetBrainPath(href, fromDocName, { literal: false });
}

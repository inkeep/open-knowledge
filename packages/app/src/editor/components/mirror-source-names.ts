import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import { useOptionalPageList } from '@/components/PageListContext';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import { useLiveDoc } from './live-doc-pool.ts';
import { mirrorSourcePath } from './mirror-source-pages.ts';
import {
  type MdastNodeLike,
  type MdxJsxFlowElementLike,
  mirrorSourceNameOf,
} from './use-mirror-source.ts';

export interface MirrorSourceEntry {
  readonly name: string;
  readonly preview: string;
}

export type MirrorSourceNames =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly entries: readonly MirrorSourceEntry[] };

const PREVIEW_LENGTH = 80;
const UNAVAILABLE_SOURCE_NAMES: MirrorSourceNames = { kind: 'unavailable' };
const LOADING_SOURCE_NAMES: MirrorSourceNames = { kind: 'loading' };
const EMPTY_SOURCE_NAMES: MirrorSourceNames = { kind: 'ready', entries: [] };
const PHRASING_PARENTS: ReadonlySet<string> = new Set([
  'paragraph',
  'heading',
  'emphasis',
  'strong',
  'delete',
  'link',
  'linkReference',
  'tableCell',
  'mdxJsxTextElement',
]);

function plainTextOf(node: MdastNodeLike): string {
  if (typeof node.value === 'string') return node.value;
  const separator = PHRASING_PARENTS.has(node.type) ? '' : ' ';
  return (node.children ?? []).map(plainTextOf).join(separator);
}

function previewOf(element: MdxJsxFlowElementLike): string {
  const text = (element.children ?? []).map(plainTextOf).join(' ').replace(/\s+/g, ' ').trim();
  if (text.length <= PREVIEW_LENGTH) return text;
  return `${graphemePrefix(text, PREVIEW_LENGTH).trimEnd()}…`;
}

export function listMirrorSources(tree: MdastNodeLike): readonly MirrorSourceEntry[] {
  const entries: MirrorSourceEntry[] = [];
  const seen = new Set<string>();
  const visit = (node: MdastNodeLike) => {
    if (node.type === 'mdxJsxFlowElement' && node.name === 'MirrorSource') {
      const element = node as MdxJsxFlowElementLike;
      const name = mirrorSourceNameOf(element);
      if (name && !seen.has(name)) {
        seen.add(name);
        entries.push({ name, preview: previewOf(element) });
      }
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return entries;
}

function mirrorSourcesIn(documentPath: string, markdown: string): MirrorSourceNames {
  let tree: MdastNodeLike;
  try {
    tree = getSharedMarkdownManager().parseToMdast(markdown) as MdastNodeLike;
  } catch (err) {
    console.warn('[Mirror] parseToMdast failed while listing source names', { documentPath, err });
    return UNAVAILABLE_SOURCE_NAMES;
  }
  return { kind: 'ready', entries: listMirrorSources(tree) };
}

export function useMirrorSourceNames(documentPath: string): MirrorSourceNames {
  const pageList = useOptionalPageList();
  const sourcePath = mirrorSourcePath(documentPath, pageList?.pages);
  const { status, statusPath } = useLiveDoc(sourcePath ?? null);
  if (sourcePath === undefined) {
    return documentPath !== '' && pageList?.loading === true
      ? LOADING_SOURCE_NAMES
      : UNAVAILABLE_SOURCE_NAMES;
  }
  if (statusPath !== sourcePath) return LOADING_SOURCE_NAMES;
  switch (status.kind) {
    case 'empty':
      return EMPTY_SOURCE_NAMES;
    case 'ready':
      return mirrorSourcesIn(sourcePath, status.text);
    case 'loading':
      return LOADING_SOURCE_NAMES;
    case 'unreachable':
    case 'at-capacity':
      return UNAVAILABLE_SOURCE_NAMES;
  }
}

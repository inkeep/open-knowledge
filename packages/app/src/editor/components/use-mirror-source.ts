import { mdastToHtml } from '@inkeep/openknowledge-core/markdown/mdast-to-html';
import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import {
  builtInComponents,
  type JsxAttributeValueSource,
  jsxAttributeValue,
  resolveLegacyProps,
} from '@inkeep/openknowledge-core/registry';
import type { PropDef } from '@inkeep/openknowledge-core/registry/types';
import { toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { useEffect, useRef, useState } from 'react';
import { useCollaborationSession } from '@/lib/collaboration-session-context';
import { normalizeDocRelativeMediaRenderProps } from '../extensions/media-render-props.ts';
import { authoredText } from '../utils/authored-text.ts';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import {
  type AcquireLiveDocResult,
  LIVE_DOC_OBSERVE_DEBOUNCE_MS,
  LIVE_DOC_SYNC_WATCHDOG_MS,
  releaseLiveDocProvider,
  useLiveDocAcquirer,
} from './live-doc-pool.ts';

interface MdxJsxAttrLike {
  type: string;
  name?: string;
  value?: JsxAttributeValueSource;
}
export interface MdxJsxFlowElementLike {
  type: 'mdxJsxFlowElement';
  name?: string | null;
  attributes?: MdxJsxAttrLike[];
  children?: MdastNodeLike[];
}
export interface MdastNodeLike {
  type: string;
  children?: MdastNodeLike[];
  [key: string]: unknown;
}
interface MdastRootLike extends MdastNodeLike {
  type: 'root';
  children: MdastNodeLike[];
}

type MirrorSourceStatus =
  | { kind: 'loading' }
  | { kind: 'ready'; html: string; src: string; name: string }
  | { kind: 'source-removed' }
  | { kind: 'name-not-found' }
  | { kind: 'empty-props' }
  | { kind: 'at-capacity' };

function builtInPropsOf(componentName: string): readonly PropDef[] {
  const meta = builtInComponents.find((component) => component.name === componentName);
  if (!meta) throw new Error(`No built-in component descriptor named '${componentName}'`);
  return meta.props;
}

const MIRROR_SOURCE_PROPS = builtInPropsOf('MirrorSource');

export function mirrorSourceNameFromProps(values: Readonly<Record<string, unknown>>): string {
  return authoredText(resolveLegacyProps(MIRROR_SOURCE_PROPS, values).name);
}

export function mirrorSourceNameOf(node: MdxJsxFlowElementLike): string {
  const values: Record<string, unknown> = {};
  for (const attr of node.attributes ?? []) {
    if (attr.type === 'mdxJsxAttribute' && attr.name !== undefined) {
      values[attr.name] = jsxAttributeValue(attr.value);
    }
  }
  return mirrorSourceNameFromProps(values);
}

export function findMirrorSource(tree: MdastNodeLike, name: string): MdxJsxFlowElementLike | null {
  if (tree.type === 'mdxJsxFlowElement') {
    const node = tree as MdxJsxFlowElementLike;
    if (node.name === 'MirrorSource' && mirrorSourceNameOf(node) === name) return node;
  }
  const children = tree.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findMirrorSource(child, name);
      if (found) return found;
    }
  }
  return null;
}

interface MdxJsxElementLike extends MdastNodeLike {
  type: 'mdxJsxFlowElement' | 'mdxJsxTextElement';
  name?: string | null;
  attributes?: MdxJsxAttrLike[];
}

const HOST_PAGE_ATTRIBUTES = new Set(['style', 'class', 'classname', 'id', 'name']);

function isMdxJsxElement(node: MdastNodeLike): node is MdxJsxElementLike {
  return node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement';
}

function isStaticHostPageAttribute(attr: MdxJsxAttrLike): boolean {
  return (
    attr.type === 'mdxJsxAttribute' &&
    HOST_PAGE_ATTRIBUTES.has(attr.name?.toLowerCase() ?? '') &&
    (attr.value === null || typeof attr.value === 'string')
  );
}

function withoutHostPageAttributes(node: MdastNodeLike): MdastNodeLike {
  const children = node.children?.map(withoutHostPageAttributes);
  const copy = children === undefined ? { ...node } : { ...node, children };
  if (!isMdxJsxElement(node) || node.attributes === undefined) return copy;
  return {
    ...copy,
    attributes: node.attributes.filter((attr) => !isStaticHostPageAttribute(attr)),
  };
}

const IMAGE_ELEMENTS = new Set(['img', 'CommonMarkImage']);
const PLAYER_ELEMENTS = new Set(['video', 'audio']);

function addressAttributeName(attr: MdxJsxAttrLike): 'src' | 'srcset' | 'poster' | null {
  if (attr.type !== 'mdxJsxAttribute' || typeof attr.value !== 'string') return null;
  const name = attr.name?.toLowerCase();
  return name === 'src' || name === 'srcset' || name === 'poster' ? name : null;
}

function withMediaAddresses(
  element: MdxJsxElementLike,
  sourceDocumentPath: string,
): MdxJsxElementLike {
  const elementName = element.name ?? '';
  const isPlayer = PLAYER_ELEMENTS.has(elementName);
  if (!isPlayer && !IMAGE_ELEMENTS.has(elementName)) return element;
  const attributes = element.attributes ?? [];
  const authored: Record<string, unknown> = {};
  for (const attr of attributes) {
    const name = addressAttributeName(attr);
    if (name !== null) authored[name] = attr.value;
  }
  const resolved = normalizeDocRelativeMediaRenderProps(elementName, authored, sourceDocumentPath);
  return {
    ...element,
    attributes: attributes.map((attr) => {
      const name = addressAttributeName(attr);
      if (name === null) return attr;
      const value = String(resolved[name]);
      return { ...attr, value: isPlayer ? toDesktopAssetHref(value) : value };
    }),
  };
}

function imageReferenceIdentifiers(nodes: readonly MdastNodeLike[]): string[] {
  return nodes.flatMap((node) => [
    ...(node.type === 'imageReference' && typeof node.identifier === 'string'
      ? [node.identifier]
      : []),
    ...imageReferenceIdentifiers(node.children ?? []),
  ]);
}

function definitionsIn(node: MdastNodeLike): MdastNodeLike[] {
  if (node.type === 'definition') return [node];
  return (node.children ?? []).flatMap(definitionsIn);
}

function withSourceMediaAddresses(
  node: MdastNodeLike,
  sourceDocumentPath: string,
  imageReferences: ReadonlySet<string>,
): MdastNodeLike {
  const children = node.children?.map((child) =>
    withSourceMediaAddresses(child, sourceDocumentPath, imageReferences),
  );
  const copy = children === undefined ? { ...node } : { ...node, children };
  const imageAddress =
    node.type === 'image' ||
    (node.type === 'definition' && imageReferences.has(String(node.identifier)));
  if (imageAddress && typeof node.url === 'string') {
    return { ...copy, url: normalizeDocRelativeAssetUrl(node.url, sourceDocumentPath) };
  }
  return isMdxJsxElement(copy) ? withMediaAddresses(copy, sourceDocumentPath) : copy;
}

export function renderMirrorSubtree(
  node: MdxJsxFlowElementLike,
  sourceDocumentPath: string,
  sourceTree: MdastNodeLike,
): string {
  const blockChildren = (node.children ?? []).map(withoutHostPageAttributes);
  const imageReferences = new Set(imageReferenceIdentifiers(blockChildren));
  const synthRoot: MdastRootLike = {
    type: 'root',
    children: [...definitionsIn(sourceTree), ...blockChildren].map((child) =>
      withSourceMediaAddresses(child, sourceDocumentPath, imageReferences),
    ),
  };
  // biome-ignore lint/suspicious/noExplicitAny: structural type match across the core boundary
  return mdastToHtml(synthRoot as any);
}

function refusedMirrorStatus(
  reason: Extract<AcquireLiveDocResult, { ok: false }>['reason'],
): MirrorSourceStatus {
  switch (reason) {
    case 'at-capacity':
      return { kind: 'at-capacity' };
    case 'inadmissible':
      return { kind: 'source-removed' };
    case 'refused':
      return { kind: 'loading' };
  }
}

export function useMirrorSource(src: string, name: string, retryToken = 0): MirrorSourceStatus {
  const collaborationSession = useCollaborationSession();
  const acquireLiveDoc = useLiveDocAcquirer();
  const [status, setStatus] = useState<MirrorSourceStatus>({ kind: 'loading' });
  const nameRef = useRef(name);
  const recomputeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    void retryToken;
    if (!src) {
      setStatus({ kind: 'empty-props' });
      return;
    }
    if (!collaborationSession) {
      setStatus({ kind: 'loading' });
      return;
    }

    const acquired = acquireLiveDoc(src, collaborationSession);
    if (!acquired.ok) {
      console.warn('[Mirror] live-doc pool refused subscription', {
        src,
        reason: acquired.reason,
      });
      setStatus(refusedMirrorStatus(acquired.reason));
      return;
    }
    const { entry } = acquired;

    const recomputeNow = () => {
      const currentName = nameRef.current;
      if (!currentName) {
        setStatus({ kind: 'empty-props' });
        return;
      }
      const markdown = entry.ySource.toString();
      if (!markdown) {
        const synced = entry.synced;
        setStatus((prev) => {
          if (synced) return { kind: 'source-removed' };
          const shownBlock = prev.kind === 'ready' && prev.src === src && prev.name === currentName;
          return shownBlock ? prev : { kind: 'loading' };
        });
        return;
      }
      let tree: MdastRootLike;
      try {
        // biome-ignore lint/suspicious/noExplicitAny: structural type match across the core boundary
        tree = getSharedMarkdownManager().parseToMdast(markdown) as any;
      } catch (err) {
        console.warn('[Mirror] parseToMdast failed', { src, name: currentName, err });
        setStatus({ kind: 'source-removed' });
        return;
      }
      const node = findMirrorSource(tree, currentName);
      if (!node) {
        setStatus({ kind: 'name-not-found' });
        return;
      }
      let html: string;
      try {
        html = renderMirrorSubtree(node, src, tree);
      } catch (err) {
        console.warn('[Mirror] renderMirrorSubtree failed', { src, name: currentName, err });
        setStatus({ kind: 'name-not-found' });
        return;
      }
      setStatus((prev) =>
        prev.kind === 'ready' && prev.html === html && prev.src === src && prev.name === currentName
          ? prev
          : { kind: 'ready', html, src, name: currentName },
      );
    };

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const recomputeDebounced = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        recomputeNow();
      }, LIVE_DOC_OBSERVE_DEBOUNCE_MS);
    };

    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const startWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (!entry.synced && !entry.suspended) setStatus({ kind: 'source-removed' });
      }, LIVE_DOC_SYNC_WATCHDOG_MS);
    };
    const unsubscribe = entry.subscribe({
      onUpdate: recomputeDebounced,
      onSynced: () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        recomputeNow();
      },
      onResuming: startWatchdog,
    });
    recomputeRef.current = recomputeNow;

    startWatchdog();

    recomputeNow();

    return () => {
      clearTimeout(watchdog);
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
      recomputeRef.current = null;
      releaseLiveDocProvider(src, collaborationSession);
    };
  }, [src, collaborationSession, acquireLiveDoc, retryToken]);

  useEffect(() => {
    nameRef.current = name;
    recomputeRef.current?.();
  }, [name]);

  return status;
}

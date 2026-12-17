import { authoredImageUrl } from '../markdown/resolve-image-url.ts';
import { type PmStructuralNode, structuralDivergence } from './pm-structural-equivalence.ts';

const RESOLVER_DERIVED_ATTRS = new Set(['src', 'href', 'size']);
const WIKI_EMBED_COMPONENTS = new Set([
  'WikiEmbedImage',
  'WikiEmbedVideo',
  'WikiEmbedAudio',
  'WikiEmbedFile',
]);

function deepDropResolverKeys<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => deepDropResolverKeys(entry)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (RESOLVER_DERIVED_ATTRS.has(key)) continue;
      out[key] = deepDropResolverKeys(entry);
    }
    return out as T;
  }
  return value;
}

function withAuthoredImageUrl(attrs: Record<string, unknown>): Record<string, unknown> {
  const { sourceUrl, ...rest } = attrs;
  return { ...rest, src: authoredImageUrl(attrs.src, sourceUrl) };
}

function stripResolverDerivedAttrs(node: PmStructuralNode): PmStructuralNode {
  const componentName = node.type === 'jsxComponent' ? node.attrs?.componentName : undefined;
  if (typeof componentName === 'string' && WIKI_EMBED_COMPONENTS.has(componentName)) {
    return deepDropResolverKeys(node);
  }
  if (node.type === 'image' && node.attrs) {
    return { ...node, attrs: withAuthoredImageUrl(node.attrs) };
  }
  const props = node.attrs?.props;
  if (componentName === 'CommonMarkImage' && props && typeof props === 'object') {
    return {
      ...node,
      attrs: { ...node.attrs, props: withAuthoredImageUrl(props as Record<string, unknown>) },
    };
  }
  if (!node.content) return node;
  return { ...node, content: node.content.map(stripResolverDerivedAttrs) };
}

export function stripMdastPositions<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((entry) => stripMdastPositions(entry)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'position') continue;
      out[key] = stripMdastPositions(entry);
    }
    return out as T;
  }
  return value;
}

function rawStandInText(node: PmStructuralNode): string {
  return (node.content ?? []).map((child) => child.text ?? '').join('');
}

function withExactStandInsRestored(
  fromSource: PmStructuralNode,
  live: PmStructuralNode,
): PmStructuralNode {
  const sourceRaw = fromSource.attrs?.sourceRaw;
  if (
    live.type === 'rawMdxFallback' &&
    fromSource.type === 'jsxComponent' &&
    typeof sourceRaw === 'string' &&
    rawStandInText(live) === sourceRaw
  ) {
    return fromSource;
  }
  const sourceChildren = fromSource.content;
  const liveChildren = live.content;
  if (!sourceChildren || !liveChildren || sourceChildren.length !== liveChildren.length) {
    return live;
  }
  return {
    ...live,
    content: liveChildren.map((child, index) =>
      withExactStandInsRestored(sourceChildren[index], child),
    ),
  };
}

function firstJsxComponent(root: PmStructuralNode): PmStructuralNode | undefined {
  if (root.type === 'jsxComponent') return root;
  if (root.content) {
    for (const child of root.content) {
      const found = firstJsxComponent(child);
      if (found) return found;
    }
  }
  return undefined;
}

export interface StructuralFreshnessCheckerOptions {
  parse: (sourceRaw: string) => PmStructuralNode;
  canonicalName?: (componentName: string) => string;
  cacheLimit?: number;
}

export interface StructuralFreshnessChecker {
  isDiverged(node: PmStructuralNode): boolean;
}

function withCanonicalNames(
  node: PmStructuralNode,
  canonicalName: (componentName: string) => string,
): PmStructuralNode {
  const name = node.attrs?.componentName;
  const canonical = typeof name === 'string' ? canonicalName(name) : name;
  return {
    ...node,
    ...(canonical !== name ? { attrs: { ...node.attrs, componentName: canonical } } : {}),
    ...(node.content
      ? { content: node.content.map((child) => withCanonicalNames(child, canonicalName)) }
      : {}),
  };
}

export function createStructuralFreshnessChecker(
  opts: StructuralFreshnessCheckerOptions,
): StructuralFreshnessChecker {
  const cacheLimit = opts.cacheLimit ?? 2048;
  const reparseCache = new Map<string, PmStructuralNode | null>();

  const reparsedStripped = (sourceRaw: string): PmStructuralNode | null => {
    const cached = reparseCache.get(sourceRaw);
    if (cached !== undefined) return cached;
    const found = firstJsxComponent(opts.parse(sourceRaw));
    const value = found ? stripResolverDerivedAttrs(stripMdastPositions(found)) : null;
    if (reparseCache.size >= cacheLimit) {
      const oldest = reparseCache.keys().next().value;
      if (oldest !== undefined) reparseCache.delete(oldest);
    }
    reparseCache.set(sourceRaw, value);
    return value;
  };

  return {
    isDiverged(node) {
      if (node.type !== 'jsxComponent' || !node.attrs || node.attrs.kind === 'expression') {
        return false;
      }
      const sourceRaw = node.attrs.sourceRaw;
      if (typeof sourceRaw !== 'string' || sourceRaw.length === 0) return false;
      const reparsed = reparsedStripped(sourceRaw);
      if (!reparsed) return false;
      const stripped = stripResolverDerivedAttrs(stripMdastPositions(node));
      const live = opts.canonicalName ? withCanonicalNames(stripped, opts.canonicalName) : stripped;
      return structuralDivergence(reparsed, withExactStandInsRestored(reparsed, live));
    },
  };
}

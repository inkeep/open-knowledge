import {
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
import { extractFrontmatterTags } from '@inkeep/openknowledge-core/frontmatter/tags';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { hasLinkGraph } from '@/lib/brain-capabilities';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { readDocumentContent } from '@/lib/document-content-client';
import { countBacklinks } from '@/lib/link-graph-client';
import { extractDocExcerpt } from './doc-excerpt.ts';

export interface InternalDocPreview {
  documentPath: string;
  title: string;
  folderPath: string | null;
  lastEditedAt: string | null;
  tags?: string[];
  backlinkCount?: number;
  excerpt?: string;
}

export interface InternalDocContentFields {
  tags: string[];
  excerpt: string;
}

export function deriveFolderPath(documentPath: string): string | null {
  const slashIndex = documentPath.lastIndexOf('/');
  return slashIndex > 0 ? documentPath.slice(0, slashIndex) : null;
}

export function extractDocTags(content: string): string[] {
  const { frontmatter } = stripFrontmatter(content);
  if (!frontmatter) return [];
  return extractFrontmatterTags(unwrapFrontmatterFences(frontmatter));
}

export function deriveContentFields(
  content: string,
  anchor: string | null,
): InternalDocContentFields {
  return {
    tags: extractDocTags(content),
    excerpt: extractDocExcerpt(content, { anchor }),
  };
}

export const CONTENT_CACHE_MAX_ENTRIES = 128;

const contentCache = new Map<string, string>();
const backlinkCountCache = new Map<string, number>();
const inflightContent = new Map<string, Promise<string | null>>();
const inflightBacklink = new Map<string, Promise<number | null>>();

registerBrainScopeReset(() => {
  contentCache.clear();
  backlinkCountCache.clear();
  inflightContent.clear();
  inflightBacklink.clear();
});

function fetchDocContent(documentPath: string): Promise<string | null> {
  return readDocumentContent(documentPath, 'link-preview');
}

async function fetchBacklinkCount(documentPath: string): Promise<number | null> {
  return (await countBacklinks([documentPath])).get(documentPath) ?? null;
}

export function loadDocContent(documentPath: string): Promise<string | null> {
  const cached = contentCache.get(documentPath);
  if (cached !== undefined) {
    contentCache.delete(documentPath);
    contentCache.set(documentPath, cached);
    return Promise.resolve(cached);
  }
  const existing = inflightContent.get(documentPath);
  if (existing) return existing;
  const scopeGeneration = getBrainScopeGeneration();
  const promise = (async () => {
    try {
      const content = await fetchDocContent(documentPath);
      if (content === null || scopeGeneration !== getBrainScopeGeneration()) return null;
      contentCache.set(documentPath, content);
      while (contentCache.size > CONTENT_CACHE_MAX_ENTRIES) {
        const oldest = contentCache.keys().next().value;
        if (oldest === undefined) break;
        contentCache.delete(oldest);
      }
      return content;
    } catch (err) {
      if (err instanceof BrainApiUnavailableError) return null;
      const failure = classifyPublicApiError(err);
      if (failure.kind !== 'aborted') {
        console.warn(
          '[link-preview] internal doc read failed:',
          failure.kind,
          failure.status ?? (err instanceof Error ? err.message : String(err)),
        );
      }
      return null;
    } finally {
      inflightContent.delete(documentPath);
    }
  })();
  inflightContent.set(documentPath, promise);
  return promise;
}

export function loadBacklinkCount(documentPath: string): Promise<number | null> {
  if (!hasLinkGraph()) return Promise.resolve(null);
  const cached = backlinkCountCache.get(documentPath);
  if (cached !== undefined) {
    backlinkCountCache.delete(documentPath);
    backlinkCountCache.set(documentPath, cached);
    return Promise.resolve(cached);
  }
  const existing = inflightBacklink.get(documentPath);
  if (existing) return existing;
  const scopeGeneration = getBrainScopeGeneration();
  const promise = (async () => {
    try {
      const count = await fetchBacklinkCount(documentPath);
      if (count === null || scopeGeneration !== getBrainScopeGeneration()) return null;
      backlinkCountCache.set(documentPath, count);
      while (backlinkCountCache.size > CONTENT_CACHE_MAX_ENTRIES) {
        const oldest = backlinkCountCache.keys().next().value;
        if (oldest === undefined) break;
        backlinkCountCache.delete(oldest);
      }
      return count;
    } catch (err) {
      if (!(err instanceof Error) || err.name !== 'AbortError') {
        console.warn(
          '[link-preview] backlink-count read failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
      return null;
    } finally {
      inflightBacklink.delete(documentPath);
    }
  })();
  inflightBacklink.set(documentPath, promise);
  return promise;
}

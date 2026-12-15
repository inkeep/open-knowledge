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
  docName: string;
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

export function deriveFolderPath(docName: string): string | null {
  const slashIndex = docName.lastIndexOf('/');
  return slashIndex > 0 ? docName.slice(0, slashIndex) : null;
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

function fetchDocContent(docName: string): Promise<string | null> {
  return readDocumentContent(docName, 'link-preview');
}

async function fetchBacklinkCount(docName: string): Promise<number | null> {
  return (await countBacklinks([docName])).get(docName) ?? null;
}

export function loadDocContent(docName: string): Promise<string | null> {
  const cached = contentCache.get(docName);
  if (cached !== undefined) {
    contentCache.delete(docName);
    contentCache.set(docName, cached);
    return Promise.resolve(cached);
  }
  const existing = inflightContent.get(docName);
  if (existing) return existing;
  const scopeGeneration = getBrainScopeGeneration();
  const promise = (async () => {
    try {
      const content = await fetchDocContent(docName);
      if (content === null || scopeGeneration !== getBrainScopeGeneration()) return null;
      contentCache.set(docName, content);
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
      inflightContent.delete(docName);
    }
  })();
  inflightContent.set(docName, promise);
  return promise;
}

export function loadBacklinkCount(docName: string): Promise<number | null> {
  if (!hasLinkGraph()) return Promise.resolve(null);
  const cached = backlinkCountCache.get(docName);
  if (cached !== undefined) {
    backlinkCountCache.delete(docName);
    backlinkCountCache.set(docName, cached);
    return Promise.resolve(cached);
  }
  const existing = inflightBacklink.get(docName);
  if (existing) return existing;
  const scopeGeneration = getBrainScopeGeneration();
  const promise = (async () => {
    try {
      const count = await fetchBacklinkCount(docName);
      if (count === null || scopeGeneration !== getBrainScopeGeneration()) return null;
      backlinkCountCache.set(docName, count);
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
      inflightBacklink.delete(docName);
    }
  })();
  inflightBacklink.set(docName, promise);
  return promise;
}

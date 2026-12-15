import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isPublicApiAnswerObject } from '@inkeep/openknowledge-core/public-api';
import { graphDataOf } from '@/components/graph-view-utils';
import { callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { documentPathOf } from '@/lib/document-paths';
import { nextPageQuery, readEveryPage } from '@/lib/list-pages';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

const LIST_BACKLINKS = publicApiCall((api) => api.brains.links.backlinks.list);
const COUNT_BACKLINKS = publicApiCall((api) => api.brains.links.backlinkCounts.get);
const LIST_FORWARD_LINKS = publicApiCall((api) => api.brains.links.forward.list);
const READ_LINK_GRAPH = publicApiCall((api) => api.brains.links.graph.get);
const LIST_TAGS = publicApiCall((api) => api.brains.tags.list);
const LIST_TAGGED_DOCUMENTS = publicApiCall((api) => api.brains.tags.documents.list);

type FieldKind = 'array' | 'object';

type DeclaredField<T> = keyof {
  [K in keyof T as string extends K ? never : number extends K ? never : K]: T[K];
} &
  string;

function readable<T>(
  procedure: string,
  answer: T,
  fields: { readonly [K in DeclaredField<T>]?: FieldKind },
): T {
  for (const [field, kind] of Object.entries<FieldKind | undefined>(fields)) {
    const value = isPublicApiAnswerObject(answer) ? answer[field] : undefined;
    const fits = kind === 'array' ? Array.isArray(value) : isPublicApiAnswerObject(value);
    if (!fits) {
      warnUnreadablePublicApiResponse('links', procedure, null, [field]);
      throw new Error(unreadableAnswerGuidance());
    }
  }
  return answer;
}

async function listedPaths(docNames: readonly string[]): Promise<Map<DocumentPath, string>> {
  const settled = await Promise.allSettled(docNames.map((docName) => documentPathOf(docName)));
  return new Map(
    settled.flatMap((result, index) => {
      const docName = docNames[index];
      return result.status === 'fulfilled' && docName !== undefined
        ? [[result.value, docName] as const]
        : [];
    }),
  );
}

export async function listBacklinks(docName: string) {
  const path = await documentPathOf(docName);
  const brain = await connectBrainApi('except-outputs');
  const answer = await readEveryPage(async (cursor) =>
    readable(
      LIST_BACKLINKS.procedure,
      await callBrainApi(LIST_BACKLINKS, brain, (list, brainId) =>
        list({ brainId, path, ...nextPageQuery(cursor) }),
      ),
      { items: 'array' },
    ),
  );
  return { ...answer, items: answer.items.toSorted((a, b) => a.path.localeCompare(b.path)) };
}

export async function countBacklinks(docNames: readonly string[]): Promise<Map<string, number>> {
  const paths = await listedPaths(docNames);
  if (paths.size === 0) return new Map();
  const brain = await connectBrainApi('except-outputs');
  const answer = await callBrainApi(COUNT_BACKLINKS, brain, (count, brainId) =>
    count({ brainId, paths: [...paths.keys()] }),
  );
  const { counts } = readable(COUNT_BACKLINKS.procedure, answer, { counts: 'object' });
  return new Map(
    [...paths].flatMap(([path, docName]) => {
      const count = counts[path];
      return count === undefined ? [] : [[docName, count] as const];
    }),
  );
}

export async function listForwardLinks(docName: string) {
  const path = await documentPathOf(docName);
  const brain = await connectBrainApi('except-outputs');
  return readEveryPage(async (cursor) =>
    readable(
      LIST_FORWARD_LINKS.procedure,
      await callBrainApi(LIST_FORWARD_LINKS, brain, (list, brainId) =>
        list({ brainId, path, ...nextPageQuery(cursor) }),
      ),
      { items: 'array' },
    ),
  );
}

export async function readLinkGraph(
  focus: { readonly path: string; readonly degrees: number } | null,
  signal?: AbortSignal,
) {
  const brain = await connectBrainApi('except-outputs');
  const answer = await callBrainApi(READ_LINK_GRAPH, brain, (read, brainId) =>
    read(
      {
        brainId,
        ...(focus === null ? {} : { path: focus.path, degrees: focus.degrees }),
      },
      { signal },
    ),
  );
  return graphDataOf(
    readable(READ_LINK_GRAPH.procedure, answer, { nodes: 'array', links: 'array' }),
  );
}

export async function listTags(signal?: AbortSignal) {
  const brain = await connectBrainApi('except-outputs');
  return readEveryPage(async (cursor) =>
    readable(
      LIST_TAGS.procedure,
      await callBrainApi(LIST_TAGS, brain, (list, brainId) =>
        list({ brainId, ...nextPageQuery(cursor) }, { signal }),
      ),
      { items: 'array' },
    ),
  );
}

export async function listTaggedDocuments(name: string) {
  const brain = await connectBrainApi('except-outputs');
  const answer = await readEveryPage(async (cursor) =>
    readable(
      LIST_TAGGED_DOCUMENTS.procedure,
      await callBrainApi(LIST_TAGGED_DOCUMENTS, brain, (list, brainId) =>
        list({ brainId, name, ...nextPageQuery(cursor) }),
      ),
      { items: 'array' },
    ),
  );
  return {
    ...answer,
    items: answer.items.toSorted((a, b) => a.path.localeCompare(b.path)),
  };
}

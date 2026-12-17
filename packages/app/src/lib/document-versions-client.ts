import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  classifyPublicApiError,
  type DocumentVersionEntrySchema,
  isPublicApiAnswerObject,
  publicApiFailureDetail,
  publicApiNotFoundResource,
} from '@inkeep/openknowledge-core/public-api';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { resolveWikiLinkTargetPath } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { queryOptions } from '@tanstack/react-query';
import type { z } from 'zod';
import { getPageListCache } from '@/editor/page-list-cache';
import { type BrainApiConnection, callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { type BrainReadScope, brainReadKey } from '@/lib/data/brain-read-scope';
import { rereadWhenListChanged } from '@/lib/data/reread-changed-list';
import { nextPageQuery, readEveryPage } from '@/lib/list-pages';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';

const LOOKUP_DOCUMENT = publicApiCall((api) => api.brains.documents.lookup);
const LIST_DOCUMENT_VERSIONS = publicApiCall((api) => api.brains.documents.versions.list);
const GET_DOCUMENT_VERSION = publicApiCall((api) => api.brains.documents.versions.get);
const LIST_DOCUMENT_HEADINGS = publicApiCall((api) => api.brains.documents.headings.list);

export interface VersionListing {
  readonly entries: TimelineEntry[];
  readonly nextCursor: string | null;
}

export interface DocumentVersionContent {
  readonly version: string;
  readonly content: string;
}

type WireVersionEntry = z.output<typeof DocumentVersionEntrySchema>;

class UnreadableHistoryAnswerError extends Error {
  constructor() {
    super(unreadableAnswerGuidance());
    this.name = 'UnreadableHistoryAnswerError';
  }
}

export function isUnreadableHistoryAnswer(error: unknown): boolean {
  return error instanceof UnreadableHistoryAnswerError;
}

function unreadableAnswer(area: string, procedure: string, field: string): Error {
  warnUnreadablePublicApiResponse(area, procedure, null, [field]);
  return new UnreadableHistoryAnswerError();
}

function answerField(answer: unknown, field: string): unknown {
  return isPublicApiAnswerObject(answer) ? answer[field] : undefined;
}

function versionEntry(procedure: string, entry: WireVersionEntry): TimelineEntry {
  const [newest, ...older] = entry.contributors;
  if (newest === undefined) throw unreadableAnswer('history', procedure, 'contributors');
  return { ...entry, contributors: [newest, ...older] };
}

function versionListing(
  procedure: string,
  page: { readonly items: readonly WireVersionEntry[]; readonly nextCursor: string | null },
): VersionListing {
  if (!Array.isArray(answerField(page, 'items')))
    throw unreadableAnswer('history', procedure, 'items');
  const nextCursor = answerField(page, 'nextCursor');
  if (nextCursor !== null && typeof nextCursor !== 'string')
    throw unreadableAnswer('history', procedure, 'nextCursor');
  return { entries: page.items.map((entry) => versionEntry(procedure, entry)), nextCursor };
}

async function readDocumentId(
  area: string,
  brain: BrainApiConnection,
  documentPath: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  return readDocumentIdAt(area, brain, storedDocumentPath(documentPath), signal);
}

async function readDocumentIdAt(
  area: string,
  brain: BrainApiConnection,
  path: DocumentPath,
  signal: AbortSignal | undefined,
): Promise<string> {
  const answer = await callBrainApi(LOOKUP_DOCUMENT, brain, (lookup, brainId) =>
    lookup({ brainId, path }, { signal }),
  );
  const id = answerField(answer, 'id');
  if (typeof id === 'string') return id;
  throw unreadableAnswer(area, LOOKUP_DOCUMENT.procedure, 'id');
}

export async function listDocumentVersions(
  documentPath: string,
  options: {
    readonly limit: number;
    readonly cursor?: string;
    readonly signal?: AbortSignal;
    readonly scope?: BrainRequestScope;
  },
): Promise<VersionListing> {
  const { scope } = options;
  const brain = await connectBrainApi('except-outputs', scope === undefined ? {} : { scope });
  const documentId = await readDocumentId('history', brain, documentPath, options.signal);
  const page = await callBrainApi(LIST_DOCUMENT_VERSIONS, brain, (list, brainId) =>
    list(
      { brainId: brainId, documentId, limit: options.limit, cursor: options.cursor },
      { signal: options.signal },
    ),
  );
  return versionListing(LIST_DOCUMENT_VERSIONS.procedure, page);
}

function logHistoryRequestFailed(
  documentPath: string,
  historyRead: 'newest' | 'older',
  error: unknown,
): void {
  const failure = classifyPublicApiError(error);
  console.error(
    JSON.stringify({
      event: 'ok-timeline-history-request-failed',
      documentPath,
      historyRead,
      errorName: error instanceof Error ? error.name : typeof error,
      errorMessage: error instanceof Error ? error.message : String(error),
      errorSource: failure.source,
      errorKind: failure.kind,
      errorCode: failure.code,
      errorStatus: failure.status,
      errorDetail: publicApiFailureDetail(error),
    }),
  );
}

const TIMELINE_VERSION_LIMIT = 100;
const TIMELINE_POLL_MS = 10_000;

export function documentVersionsOptions(scope: BrainReadScope, documentPath: string) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'documents', 'versions', 'list'], {
      brainId: scope.brainId,
      documentPath,
      limit: TIMELINE_VERSION_LIMIT,
    }),
    queryFn: async ({ signal }) => {
      try {
        return await listDocumentVersions(documentPath, { limit: TIMELINE_VERSION_LIMIT, signal });
      } catch (error) {
        if (publicApiNotFoundResource(error) === 'document')
          return { entries: [], nextCursor: null };
        if (!signal.aborted) logHistoryRequestFailed(documentPath, 'newest', error);
        throw error;
      }
    },
    networkMode: 'offlineFirst',
    refetchInterval: (query) =>
      query.state.status === 'error' ? TIMELINE_POLL_MS * 2 : TIMELINE_POLL_MS,
  });
}

export type OlderVersionsPage =
  | { readonly kind: 'listed'; readonly listing: VersionListing }
  | { readonly kind: 'absent' };

export async function listOlderDocumentVersions(
  documentPath: string,
  cursor: string,
  scope: BrainRequestScope,
): Promise<OlderVersionsPage> {
  try {
    const listing = await listDocumentVersions(documentPath, {
      limit: TIMELINE_VERSION_LIMIT,
      cursor,
      scope,
    });
    return { kind: 'listed', listing };
  } catch (error) {
    if (scope.signal.aborted) throw error;
    if (publicApiNotFoundResource(error) === 'document') return { kind: 'absent' };
    logHistoryRequestFailed(documentPath, 'older', error);
    throw error;
  }
}

export async function openDocumentVersionReader(documentPath: string, signal?: AbortSignal) {
  const brain = await connectBrainApi('except-outputs', { scope: takeBrainRequestScope() });
  const documentId = await readDocumentId('history', brain, documentPath, signal);
  return async (version: string): Promise<DocumentVersionContent> => {
    signal?.throwIfAborted();
    const answer = await callBrainApi(GET_DOCUMENT_VERSION, brain, (get, brainId) =>
      get({ brainId, documentId, version }, { signal }),
    );
    if (typeof answerField(answer, 'content') !== 'string')
      throw unreadableAnswer('history', GET_DOCUMENT_VERSION.procedure, 'content');
    return answer;
  };
}

export async function getDocumentVersion(
  documentPath: string,
  version: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<DocumentVersionContent> {
  const readVersion = await openDocumentVersionReader(documentPath, options.signal);
  return readVersion(version);
}

export async function listWikiLinkTargetHeadings(target: string): Promise<HeadingEntry[]> {
  const listing = getPageListCache();
  const brain = await connectBrainApi('except-outputs');
  return listHeadingsAt(
    brain,
    storedDocumentPath(
      listing === null ? target : (resolveWikiLinkTargetPath(target, listing) ?? target),
    ),
  );
}

export async function listDocumentHeadings(documentPath: string): Promise<HeadingEntry[]> {
  const brain = await connectBrainApi('except-outputs');
  return listHeadingsAt(brain, storedDocumentPath(documentPath));
}

async function listHeadingsAt(
  brain: BrainApiConnection,
  path: DocumentPath,
): Promise<HeadingEntry[]> {
  const documentId = await readDocumentIdAt('headings', brain, path, undefined);
  const readPage = async (cursor: string | undefined) => {
    const answer: unknown = await callBrainApi(LIST_DOCUMENT_HEADINGS, brain, (list, brainId) =>
      list({ brainId, documentId, ...nextPageQuery(cursor) }),
    );
    if (!isPublicApiAnswerObject(answer) || !Array.isArray(answer.items))
      throw unreadableAnswer('headings', LIST_DOCUMENT_HEADINGS.procedure, 'items');
    const nextCursor = answerField(answer, 'nextCursor');
    if (nextCursor !== null && typeof nextCursor !== 'string')
      throw unreadableAnswer('headings', LIST_DOCUMENT_HEADINGS.procedure, 'nextCursor');
    return answer as { items: HeadingEntry[]; nextCursor: string | null };
  };
  return (await rereadWhenListChanged(() => readEveryPage(readPage))).items;
}

import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';

export function contributor(id: string, name: string = id): WriterCredit {
  return { createdBy: { id: id, name, image: null, email: '' }, actor: null };
}

export const OUTSIDE_CHANGE: WriterCredit = { createdBy: null, actor: { name: 'File System' } };

export function editEntry(version: string, author: string): TimelineEntry {
  return {
    version,
    previousVersion: null,
    startedAt: '2026-04-16T23:58:00Z',
    endedAt: '2026-04-17T00:00:00Z',
    rename: null,
    contributors: [contributor(author)],
    summaries: [],
  };
}

export function problemResponse(status: number, type: string, title: string): Response {
  return new Response(JSON.stringify({ type, title, status }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  });
}

export const DOCUMENT_NOT_OPEN_TITLE =
  'Document is not currently open — open it in the editor first.';

const RESTORE_REFUSALS = {
  'document-not-open': [409, DOCUMENT_NOT_OPEN_TITLE],
  'version-unreadable': [410, 'This version can no longer be read.'],
} as const satisfies Record<string, readonly [number, string]>;

export function restoreRefusal(type: keyof typeof RESTORE_REFUSALS): Response {
  const [status, title] = RESTORE_REFUSALS[type];
  return problemResponse(status, `urn:openknowledge:error:${type}`, title);
}

const RESTORE_ENTRIES: readonly TimelineEntry[] = [
  editEntry('a'.repeat(40), 'Ada'),
  editEntry('b'.repeat(40), 'Bea'),
];

export interface RollbackHarness {
  readonly requests: () => number;
  readonly answer: (input: RequestInfo | URL) => Promise<Response>;
  readonly resolve: (response: Response) => void;
  readonly rearm: () => void;
}

export function createRollbackHarness(): RollbackHarness {
  let pending = Promise.withResolvers<Response>();
  let requests = 0;
  return {
    requests: () => requests,
    answer(input) {
      const metadata = documentMetadataAnswer(input);
      if (metadata !== null) return Promise.resolve(metadata);
      if (listsDocumentVersions(input)) {
        return Promise.resolve(Response.json({ items: RESTORE_ENTRIES, nextCursor: null }));
      }
      if (String(input).includes('brain:restoreVersion')) {
        requests += 1;
        return pending.promise;
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
    resolve(response) {
      pending.resolve(response);
    },
    rearm() {
      pending = Promise.withResolvers<Response>();
    },
  };
}

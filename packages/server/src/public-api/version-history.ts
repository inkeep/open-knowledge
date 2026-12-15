import type { DocumentVersionEntrySchema } from '@inkeep/openknowledge-core/public-api';
import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import type { ORPCError } from '@orpc/server';
import { z } from 'zod';
import { BrainOperationError } from '../brain-operation-error.ts';
import { getLogger } from '../runtime-logger.ts';
import { NotImplementedError } from '../storage/not-implemented-error.ts';
import {
  type HistoryListing,
  type HistoryListRequest,
  HistoryPositionSchema,
  type VersionContentRequest,
  type VersionContentResult,
} from '../storage/providers.ts';
import { type PublicApiErrorFactories, withoutRetryAfter } from './handler.ts';

export interface BrainVersionHistory {
  listHistory(request: HistoryListRequest): Promise<HistoryListing>;
  readVersionContent(request: VersionContentRequest): Promise<VersionContentResult>;
}

export class VersionHistoryUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'VersionHistoryUnavailableError';
  }
}

export class VersionHistoryUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VersionHistoryUnsupportedError';
  }
}

export class VersionHistoryRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VersionHistoryRequestError';
  }
}

type HistoryErrors = PublicApiErrorFactories<'BAD_REQUEST'> & {
  readonly SERVICE_UNAVAILABLE: (options: {
    readonly message: string;
    readonly cause: unknown;
  }) => ORPCError<'SERVICE_UNAVAILABLE', unknown>;
};

export interface HistoryReadTarget {
  readonly requestId: string | undefined;
  readonly docId?: string;
  readonly version?: string;
  readonly path?: string;
}

type HistoryFailureKind = 'invalid' | 'unsupported' | 'unavailable';

function classifyHistoryFailure(
  error: unknown,
): { readonly kind: HistoryFailureKind; readonly message: string } | undefined {
  if (error instanceof VersionHistoryRequestError)
    return { kind: 'invalid', message: error.message };
  if (error instanceof VersionHistoryUnsupportedError)
    return { kind: 'unsupported', message: error.message };
  if (error instanceof VersionHistoryUnavailableError)
    return { kind: 'unavailable', message: error.message };
  if (error instanceof NotImplementedError)
    return { kind: 'unsupported', message: 'This brain does not keep version history' };
  if (error instanceof BrainOperationError && error.problem.status === 400)
    return { kind: 'invalid', message: error.problem.title };
  if (error instanceof BrainOperationError && error.problem.status === 503)
    return { kind: 'unavailable', message: error.problem.title };
  return undefined;
}

export function versionHistoryFailure(
  errors: HistoryErrors,
  error: unknown,
  { requestId, ...target }: HistoryReadTarget,
): unknown {
  const failure = classifyHistoryFailure(error);
  switch (failure?.kind) {
    case 'invalid':
      return errors.BAD_REQUEST({ message: failure.message });
    case 'unsupported':
      return withoutRetryAfter(
        errors.SERVICE_UNAVAILABLE({ message: failure.message, cause: error }),
      );
    case 'unavailable':
      return errors.SERVICE_UNAVAILABLE({ message: failure.message, cause: error });
  }
  getLogger('history').error(
    { err: error, ...(requestId === undefined ? {} : { requestId }), ...target },
    'History read failed.',
  );
  return error;
}

export function decodeOffsetPageCursor(cursor: string | undefined): number | undefined {
  if (cursor === undefined) return 0;
  try {
    const decoded = atob(cursor);
    if (/^(0|[1-9]\d*)$/.test(decoded)) {
      const offset = Number(decoded);
      if (Number.isSafeInteger(offset)) return offset;
    }
  } catch {}
  return undefined;
}

const VERSION_CURSOR_PREFIX = 'v1.';

const versionCursorSchema = z.strictObject({
  offset: z.int().positive(),
  after: HistoryPositionSchema.optional(),
});

export function versionHistoryPageRequest(
  errors: PublicApiErrorFactories<'BAD_REQUEST'>,
  cursor: string | undefined,
): Pick<HistoryListRequest, 'offset' | 'after'> {
  if (cursor === undefined) return { offset: 0 };
  if (cursor.startsWith(VERSION_CURSOR_PREFIX)) {
    try {
      const value: unknown = JSON.parse(atob(cursor.slice(VERSION_CURSOR_PREFIX.length)));
      const parsed = versionCursorSchema.safeParse(value);
      if (parsed.success) return parsed.data;
    } catch {}
  } else {
    const offset = decodeOffsetPageCursor(cursor);
    if (offset !== undefined) return { offset };
  }
  throw errors.BAD_REQUEST({ message: 'Invalid version page cursor' });
}

type PublicVersionEntry = z.input<typeof DocumentVersionEntrySchema>;

type VersionParents = Pick<PublicVersionEntry, 'brainId' | 'documentId'>;

export function publicVersionEntry(
  entry: TimelineEntry,
  parents: VersionParents,
): PublicVersionEntry {
  return {
    ...parents,
    version: entry.version,
    previousVersion: entry.previousVersion,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt,
    rename: entry.rename,
    contributors: entry.contributors.map(({ createdBy, actor }) => ({ createdBy, actor })),
    summaries: [...entry.summaries],
  };
}

export function versionPage(listing: HistoryListing, offset: number, parents: VersionParents) {
  const continuation = listing.continuation ?? { offset: offset + listing.entries.length };
  return {
    items: listing.entries.map((entry) => publicVersionEntry(entry, parents)),
    nextCursor:
      listing.hasMore && listing.entries.length > 0
        ? VERSION_CURSOR_PREFIX + btoa(JSON.stringify(continuation))
        : null,
  };
}

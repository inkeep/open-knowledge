import { publicTrashEntry } from '@inkeep/openknowledge-core';
import type { BrainApplication } from './brain-application.ts';
import { type BrainOperationError, operationProblem } from './brain-operation-error.ts';
import { directoryScopeOf } from './cc1-broadcast.ts';
import { pageWrite } from './public-api/operations.ts';
import type { TrashCaller, TrashOperations } from './public-api/trash.ts';
import { restoreUnsettledProblem } from './services/trash-answers.ts';
import type { CatalogTrash, TrashEntryRestoreRefusal } from './storage/providers.ts';

const DAY_MS = 86_400_000;

interface TrashPosition {
  readonly deletedAt: number;
  readonly id: string;
}

function newestDeletedFirst(a: TrashPosition, b: TrashPosition): number {
  return b.deletedAt - a.deletedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function trashCursor({ deletedAt, id }: TrashPosition): string {
  const bytes = new TextEncoder().encode(JSON.stringify([deletedAt, id]));
  return btoa(String.fromCharCode(...bytes));
}

function trashCursorPosition(cursor: string): TrashPosition | undefined {
  try {
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        Uint8Array.from(atob(cursor), (character) => character.charCodeAt(0)),
      ),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' &&
      value[1].length > 0
    )
      return { deletedAt: value[0], id: value[1] };
  } catch {}
  return undefined;
}

function trashPage<Entry extends TrashPosition>(
  entries: readonly Entry[],
  request: { readonly cursor?: string; readonly limit: number },
): {
  readonly page: readonly Entry[];
  readonly nextCursor: string | null;
  readonly totalCount: number;
} {
  const after = request.cursor === undefined ? undefined : trashCursorPosition(request.cursor);
  if (request.cursor !== undefined && after === undefined)
    throw operationProblem(
      400,
      'invalid-request',
      'This trash page cursor is not a nextCursor from the trash list.',
    );
  const ordered = entries.toSorted(newestDeletedFirst);
  const remaining =
    after === undefined ? ordered : ordered.filter((entry) => newestDeletedFirst(after, entry) < 0);
  const page = remaining.slice(0, request.limit);
  const last = page.at(-1);
  return {
    page,
    nextCursor: remaining.length > page.length && last !== undefined ? trashCursor(last) : null,
    totalCount: ordered.length,
  };
}

export function catalogTrashRetentionDays(trash: Pick<CatalogTrash, 'lifetimeMs'>): number {
  return Math.max(1, Math.round(trash.lifetimeMs / DAY_MS));
}

function restoreRefusal(reason: TrashEntryRestoreRefusal): BrainOperationError {
  switch (reason) {
    case 'not-found':
      return operationProblem(
        404,
        'not-found',
        'Nothing in the trash has this id. It may have been restored, emptied or expired.',
      );
    case 'stale':
      return operationProblem(
        409,
        'trash-entry-stale',
        'This was restored or deleted again since, so this entry can no longer bring it back.',
      );
    case 'name-taken':
      return operationProblem(
        409,
        'doc-already-exists',
        'Every name it could come back under is taken, or a skill with its name is there now.',
      );
    case 'secret-path':
      return operationProblem(
        400,
        'reserved-doc-name',
        'It would come back at a path that names a credentials file or folder, which is never stored.',
      );
    default:
      throw new Error(`unhandled trash-restore refusal: ${String(reason satisfies never)}`);
  }
}

export function createCatalogTrashOperations(
  application: BrainApplication,
  trash: CatalogTrash,
): TrashOperations {
  const authorized = async (write: ReturnType<typeof pageWrite>) => {
    const authority = await write.actionAccess?.require();
    return authority === undefined ? {} : { authority };
  };
  const editing = async (caller: TrashCaller, summary?: string) => {
    const write = pageWrite(application, caller.context, summary);
    return { attribution: write.attribution, ...(await authorized(write)) };
  };

  return {
    async listTrash(input) {
      const { page, nextCursor, totalCount } = trashPage(await trash.list(), input);
      return {
        items: page.map(publicTrashEntry),
        nextCursor,
        ...(input.includeTotalCount === true ? { totalCount } : {}),
        retentionDays: catalogTrashRetentionDays(trash),
      };
    },

    async getTrashEntry(input) {
      const entry = (await trash.list()).find((candidate) => candidate.id === input.entryId);
      if (entry === undefined) throw restoreRefusal('not-found');
      return publicTrashEntry(entry);
    },

    async restoreTrashEntry(input, caller) {
      const outcome = await trash
        .restore({
          entryId: input.entryId,
          ...(await editing(caller, input.summary)),
        })
        .catch((error: unknown) => {
          throw restoreUnsettledProblem(error) ?? error;
        });
      if (!outcome.ok) throw restoreRefusal(outcome.reason);
      if (outcome.state === 'restored')
        application.signal('files', directoryScopeOf([outcome.restoredPath]));
      return {
        entry: publicTrashEntry(outcome.entry),
        restoredPath: outcome.restoredPath,
        filesMissing: outcome.bytesMissing === true,
      };
    },

    async deleteTrashEntry(input, caller) {
      const outcome = await trash.deleteForGood({
        entryId: input.entryId,
        ...(await authorized(pageWrite(application, caller.context))),
      });
      if (!outcome.ok) throw restoreRefusal(outcome.reason);
      return { entry: publicTrashEntry(outcome.entry) };
    },

    async emptyTrash(caller) {
      const { removed } = await trash.empty(
        await authorized(pageWrite(application, caller.context)),
      );
      return { removed, failed: 0 };
    },
  };
}

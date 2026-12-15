import type { TrashEntry } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api/brain-action-denied';
import type { BrainActionPermission } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import { ORPCError } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import type { BrainApplication } from './brain-application.ts';
import { BrainOperationError } from './brain-operation-error.ts';
import { createCatalogTrashOperations } from './catalog-trash.ts';
import { directoryScopeOf } from './cc1-broadcast.ts';
import { brainAuthorization } from './public-api/brain-authorization.test-helper.ts';
import { declaredActor } from './public-api/brain-authorization.ts';
import type { OperationContext } from './public-api/operations.ts';
import type { TrashCaller, TrashOperations } from './public-api/trash.ts';
import { publicBrainActions } from './public-brain-actions.ts';
import type { CatalogTrash, TrashEntryRestoreResult } from './storage/providers.ts';

const entry: TrashEntry = {
  id: 'folder:f1:10',
  kind: 'folder',
  path: 'trip',
  deletedAt: 10,
  expiresAt: 10 + 86_400_000,
  bytes: 7,
  fileCount: 2,
};

function catalogTrash(overrides: Partial<CatalogTrash> = {}): CatalogTrash {
  return {
    lifetimeMs: 86_400_000,
    list: () => Promise.reject(new Error('not called')),
    restore: () => Promise.reject(new Error('not called')),
    deleteForGood: () => Promise.reject(new Error('not called')),
    empty: () => Promise.reject(new Error('not called')),
    ...overrides,
  };
}

function project(signals: unknown[] = []): BrainApplication {
  return {
    signal: (_channel: string, scope: unknown) => signals.push(scope),
  } as unknown as BrainApplication;
}

const GRANTED = {
  viewer: ['can_view'],
  editor: ['can_view', 'can_edit'],
} as const satisfies Record<string, readonly BrainActionPermission[]>;

const TRASH_ROUTES = publicApiContract.brains.trash;

function caller(
  role: keyof typeof GRANTED = 'editor',
  route: keyof typeof TRASH_ROUTES = 'list',
): TrashCaller {
  const granted: readonly BrainActionPermission[] = GRANTED[role];
  const actionAccess = publicBrainActions({
    require: async (permission) => {
      if (!granted.includes(permission))
        throw new BrainActionDeniedError('permission', { permission });
      return { assertCurrent: () => undefined };
    },
  });
  const context = {
    actor: declaredActor(
      { workspaceId: 'p', actor: { kind: 'principal', id: 'person-1' }, actionAccess },
      TRASH_ROUTES[route],
    ),
    getAuthorization: brainAuthorization(role),
    request: new Request('https://cloud.example/v1/brains/p/trash'),
  } as unknown as OperationContext;
  return { context, agent: {} };
}

async function refusalOf(run: Promise<unknown> | undefined): Promise<ORPCError<string, unknown>> {
  const error = await run?.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(ORPCError);
  return error as ORPCError<string, unknown>;
}

const FIRST_PAGE = { limit: 50 } as const;

async function problemOf(run: Promise<unknown>): Promise<BrainOperationError['problem']> {
  const error = await run.then(
    () => undefined,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(BrainOperationError);
  return (error as BrainOperationError).problem;
}

describe('Cloud trash operations', () => {
  test('the list answers each entry with its kind and ISO times, and the lifetime in days', async () => {
    const page = { ...entry, id: 'doc:d1:20', kind: 'file', deletedAt: 20 } as const;
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({ list: async () => [entry, page] }),
    );

    expect(await trash.listTrash(FIRST_PAGE, caller())).toEqual({
      items: [
        {
          id: 'doc:d1:20',
          kind: 'document',
          path: 'trip',
          deletedAt: new Date(20).toISOString(),
          createdAt: new Date(20).toISOString(),
          expiresAt: new Date(10 + 86_400_000).toISOString(),
          bytes: 7,
          fileCount: 2,
        },
        {
          id: 'folder:f1:10',
          kind: 'folder',
          path: 'trip',
          deletedAt: new Date(10).toISOString(),
          createdAt: new Date(10).toISOString(),
          expiresAt: new Date(10 + 86_400_000).toISOString(),
          bytes: 7,
          fileCount: 2,
        },
      ],
      nextCursor: null,
      retentionDays: 1,
    });
  });

  test('the list pages through every entry once, the most recently deleted first, across entries deleted at the same time', async () => {
    const deleted = [5, 9, 9, 1, 7].map((deletedAt, index) => ({
      ...entry,
      id: `doc:d${index}:${deletedAt}`,
      deletedAt,
    }));
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({ list: async () => deleted }),
    );

    const pages: string[][] = [];
    let cursor: string | null | undefined;
    do {
      const listed = await trash.listTrash(
        { ...(cursor === undefined || cursor === null ? {} : { cursor }), limit: 1 },
        caller(),
      );
      pages.push(listed.items.map(({ id }) => id));
      cursor = listed.nextCursor;
    } while (cursor !== null);

    expect(pages).toEqual([['doc:d1:9'], ['doc:d2:9'], ['doc:d4:7'], ['doc:d0:5'], ['doc:d3:1']]);
  });

  test('a later page skips an entry that left the trash, resumes after a page whose last entry left, and lists no entry twice', async () => {
    let held = [40, 30, 20, 10].map((deletedAt) => ({
      ...entry,
      id: `doc:d:${deletedAt}`,
      deletedAt,
    }));
    const trash = createCatalogTrashOperations(project(), catalogTrash({ list: async () => held }));

    const first = await trash.listTrash({ limit: 2 }, caller());
    held = held.filter(({ id }) => id !== 'doc:d:30' && id !== 'doc:d:20');
    const second = await trash.listTrash({ cursor: first.nextCursor ?? '', limit: 2 }, caller());

    expect([first.items, second.items].map((items) => items.map(({ id }) => id))).toEqual([
      ['doc:d:40', 'doc:d:30'],
      ['doc:d:10'],
    ]);
    expect(second.nextCursor).toBeNull();
  });

  test.each([1, 2])(
    'includeTotalCount counts every entry a whole walk at limit %i lists, on every page',
    async (limit) => {
      const deleted = [5, 9, 9, 1, 7].map((deletedAt, index) => ({
        ...entry,
        id: `doc:d${index}:${deletedAt}`,
        deletedAt,
      }));
      const trash = createCatalogTrashOperations(
        project(),
        catalogTrash({ list: async () => deleted }),
      );

      const counts: (number | undefined)[] = [];
      let listed = 0;
      let cursor: string | null | undefined;
      do {
        const page = await trash.listTrash(
          {
            ...(cursor === undefined || cursor === null ? {} : { cursor }),
            limit,
            includeTotalCount: true,
          },
          caller(),
        );
        counts.push(page.totalCount);
        listed += page.items.length;
        cursor = page.nextCursor;
      } while (cursor !== null);

      expect(listed).toBe(5);
      expect(counts).toEqual(counts.map(() => 5));
      expect(counts.length).toBeGreaterThan(1);
    },
  );

  test('the count follows the trash as it is when the page is read', async () => {
    let held = [40, 30, 20, 10].map((deletedAt) => ({
      ...entry,
      id: `doc:d:${deletedAt}`,
      deletedAt,
    }));
    const trash = createCatalogTrashOperations(project(), catalogTrash({ list: async () => held }));

    const first = await trash.listTrash({ limit: 2, includeTotalCount: true }, caller());
    held = held.filter(({ id }) => id !== 'doc:d:10');
    const second = await trash.listTrash(
      { cursor: first.nextCursor ?? '', limit: 2, includeTotalCount: true },
      caller(),
    );

    expect([first.totalCount, second.totalCount]).toEqual([4, 3]);
  });

  test.each([{}, { includeTotalCount: false }])(
    'the list carries no count when asked with %o',
    async (asked) => {
      const trash = createCatalogTrashOperations(
        project(),
        catalogTrash({ list: async () => [entry] }),
      );

      const page = await trash.listTrash({ limit: 1, ...asked }, caller());
      expect(page.items).toHaveLength(1);
      expect(page).not.toHaveProperty('totalCount');
    },
  );

  test.each(['not-a-cursor', btoa('[1]')])(
    'the list refuses a cursor that is not in the form of a nextCursor (%s) with 400',
    async (cursor) => {
      const trash = createCatalogTrashOperations(
        project(),
        catalogTrash({ list: async () => [entry] }),
      );

      expect(await problemOf(trash.listTrash({ cursor, limit: 1 }, caller()))).toMatchObject({
        status: 400,
        type: 'urn:openknowledge:error:invalid-request',
      });
    },
  );

  test('reading one entry answers it as the list does, and an entry the trash does not hold as 404', async () => {
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({ list: async () => [entry] }),
    );

    expect(await trash.getTrashEntry({ entryId: entry.id }, caller('viewer', 'get'))).toEqual(
      (await trash.listTrash(FIRST_PAGE, caller())).items[0],
    );
    expect(
      await problemOf(trash.getTrashEntry({ entryId: 'folder:f1:9' }, caller('viewer', 'get'))),
    ).toMatchObject({ status: 404, type: 'urn:openknowledge:error:not-found' });
  });

  test('a restore answers where the item landed and announces the changed folder', async () => {
    const signals: unknown[] = [];
    const requests: unknown[] = [];
    const trash = createCatalogTrashOperations(
      project(signals),
      catalogTrash({
        restore: async (request) => {
          requests.push(request);
          return {
            ok: true,
            state: 'restored',
            restoredPath: 'trip-1',
            entry,
            restoredDocs: [
              { id: 'd2' as never, path: storedDocumentPath('trip-1/zeta.md') },
              { id: 'd1' as never, path: storedDocumentPath('trip-1/alpha.md') },
            ],
          };
        },
      }),
    );

    expect(
      await trash.restoreTrashEntry({ entryId: entry.id }, caller('editor', 'restore')),
    ).toMatchObject({
      entry: { id: entry.id, path: 'trip' },
      restoredPath: 'trip-1',
      filesMissing: false,
    });
    expect(signals).toEqual([directoryScopeOf(['trip-1'])]);
    expect(requests).toMatchObject([{ entryId: entry.id, attribution: { actor: 'person-1' } }]);
  });

  test('a retried restore answers where the item is without announcing a change', async () => {
    const signals: unknown[] = [];
    const trash = createCatalogTrashOperations(
      project(signals),
      catalogTrash({
        restore: async () => ({
          ok: true,
          state: 'already-live',
          restoredPath: 'kept',
          entry,
          restoredDocs: [],
        }),
      }),
    );

    expect(
      await trash.restoreTrashEntry({ entryId: entry.id }, caller('editor', 'restore')),
    ).toMatchObject({
      restoredPath: 'kept',
    });
    expect(signals).toEqual([]);
  });

  test.each([
    [
      'restore an entry',
      'restore',
      (trash: TrashOperations, who: TrashCaller) =>
        trash.restoreTrashEntry({ entryId: entry.id }, who),
    ],
    [
      'delete an entry for good',
      'delete',
      (trash: TrashOperations, who: TrashCaller) =>
        trash.deleteTrashEntry({ entryId: entry.id }, who),
    ],
    [
      'empty the trash',
      'empty',
      (trash: TrashOperations, who: TrashCaller) => trash.emptyTrash(who),
    ],
  ] as const)(
    'a viewer cannot %s: it is refused as INSUFFICIENT_ROLE for lacking can_edit and the trash is untouched',
    async (_action, route, run) => {
      let touched = false;
      const trash = createCatalogTrashOperations(
        project(),
        catalogTrash({
          restore: async () => {
            touched = true;
            return { ok: true, state: 'restored', restoredPath: 'trip', entry, restoredDocs: [] };
          },
          deleteForGood: async () => {
            touched = true;
            return { ok: true, state: 'deleted', entry };
          },
          empty: async () => {
            touched = true;
            return { removed: 1 };
          },
        }),
      );

      expect(await refusalOf(run(trash, caller('viewer', route)))).toMatchObject({
        code: 'INSUFFICIENT_ROLE',
        data: { permission: 'can_edit' },
      });
      expect(touched).toBe(false);
    },
  );

  test.each([
    ['not-found', 404, 'urn:openknowledge:error:not-found'],
    ['stale', 409, 'urn:openknowledge:error:trash-entry-stale'],
    ['name-taken', 409, 'urn:openknowledge:error:doc-already-exists'],
    ['secret-path', 400, 'urn:openknowledge:error:reserved-doc-name'],
  ] as const)('a %s refusal answers %i', async (reason, status, type) => {
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({
        restore: async (): Promise<TrashEntryRestoreResult> => ({ ok: false, reason }),
      }),
    );

    expect(
      await problemOf(trash.restoreTrashEntry({ entryId: entry.id }, caller('editor', 'restore'))),
    ).toMatchObject({ status, type });
  });

  test('emptying answers how many entries it deleted for good', async () => {
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({ empty: async () => ({ removed: 3 }) }),
    );

    expect(await trash.emptyTrash(caller('editor', 'empty'))).toEqual({ removed: 3, failed: 0 });
  });

  test('deleting an entry for good answers it, and refuses a stale entry', async () => {
    const trash = createCatalogTrashOperations(
      project(),
      catalogTrash({
        deleteForGood: async (request) =>
          request.entryId === entry.id
            ? { ok: true, state: 'deleted', entry }
            : { ok: false, reason: 'stale' },
      }),
    );

    expect(
      await trash.deleteTrashEntry({ entryId: entry.id }, caller('editor', 'delete')),
    ).toMatchObject({
      entry: { id: entry.id, path: 'trip' },
    });
    expect(
      await problemOf(
        trash.deleteTrashEntry({ entryId: 'folder:f1:9' }, caller('editor', 'delete')),
      ),
    ).toMatchObject({ status: 409, type: 'urn:openknowledge:error:trash-entry-stale' });
  });
});

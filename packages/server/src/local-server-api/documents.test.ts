import type { DocNoticeWire } from '@inkeep/openknowledge-core';
import { encodeLocalListCursor } from '@inkeep/openknowledge-core/local-api';
import { afterAll, describe, expect, test, vi } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { STORE_BACKED_OPERATIONS } from '../local-server-api.ts';
import { createMutationGate } from '../mutation-gate.ts';
import {
  SINGLE_FILE_PREVIEW_REFUSAL,
  STORE_BACKED_REFUSAL,
} from '../public-api/local-call-semantics.ts';
import type {
  DocNoticePosition,
  LocalDocumentsApiDeps,
  RefreshDocumentsFromDisk,
} from './documents.ts';
import {
  buildProcedureRig,
  callProcedure,
  LOOPBACK_PEER,
  type ProcedureRigOptions,
  peer,
} from './procedure-rig.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

const NOTICES_PATH = '/v1/local/doc-notices';
const DISMISS_PATH = '/v1/local/doc-notices/dismiss';
const REFRESH_PATH = '/v1/local/documents/refresh';

const NOTICE: DocNoticeWire = {
  id: 'n-1',
  docName: 'notes',
  file: 'notes.md',
  kind: 'both_kept',
  kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
  createdAt: '2026-10-20T12:00:00.000Z',
  lastAt: '2026-10-20T12:00:00.000Z',
  events: 1,
};

function listed({ docName: _docName, ...notice }: DocNoticeWire) {
  return { ...notice, path: notice.file };
}

type Ledger = NonNullable<LocalDocumentsApiDeps['docNotices']>;

const newestNoticeFirst = (left: DocNoticePosition, right: DocNoticePosition) =>
  right.at - left.at || right.id - left.id;

function ledger(notices: DocNoticeWire[] = [NOTICE]) {
  const listed = () =>
    notices
      .map((notice, index) => ({
        position: { at: Date.parse(notice.createdAt), id: index + 1 },
        notice,
      }))
      .filter(({ notice }) => notice.id !== 'gone')
      .toSorted((a, b) => newestNoticeFirst(a.position, b.position));
  return {
    list: vi.fn<Ledger['list']>(async ({ after, limit, includeTotalCount }) => ({
      notices: listed()
        .filter(({ position }) => after === undefined || newestNoticeFirst(position, after) > 0)
        .slice(0, limit),
      totalCount: includeTotalCount ? listed().length : undefined,
    })),
    dismiss: vi.fn<Ledger['dismiss']>(() => true),
  };
}

const FOLDER_HOST_OPERATIONS: ReadonlySet<string> = new Set([
  ...STORE_BACKED_OPERATIONS,
  'local_docNotices_list',
  'local_docNotices_dismiss',
  'local_documents_refresh',
]);

function rig(
  documents: Partial<LocalDocumentsApiDeps>,
  options: Omit<ProcedureRigOptions, 'contentDir' | 'skillsHome'> = {},
) {
  const contentDir = makeTempDir('documents-procedures-');
  return buildProcedureRig({
    contentDir,
    skillsHome: contentDir,
    documents,
    storeBackedOperations: FOLDER_HOST_OPERATIONS,
    ...options,
  });
}

describe('document notices', () => {
  test('lists the notices supplied by the scoped provider', async () => {
    const docNotices = ledger();
    const res = await callProcedure(rig({ docNotices }), NOTICES_PATH);

    expect([res.status, res.body]).toEqual([200, { items: [listed(NOTICE)], nextCursor: null }]);
    expect(docNotices.list).toHaveBeenCalledOnce();
  });

  test('names each notice’s document by its full path, an MDX page and a text document alike, and a skill outside the brain by its skill name', async () => {
    const page: DocNoticeWire = {
      ...NOTICE,
      id: 'n-1',
      docName: 'notes/plan',
      file: 'notes/plan.mdx',
    };
    const text: DocNoticeWire = {
      id: 'n-2',
      docName: 'config.yaml',
      file: 'config.yaml',
      kind: 'save_held',
      cause: 'not_utf8',
      createdAt: '2026-10-20T11:00:00.000Z',
      lastAt: '2026-10-20T11:00:00.000Z',
      events: 1,
    };
    const skill: DocNoticeWire = {
      ...NOTICE,
      id: 'n-3',
      docName: '__extskill__/demo',
      file: '~/.claude/skills/demo/SKILL.md',
      createdAt: '2026-10-20T10:00:00.000Z',
    };
    const res = await callProcedure(rig({ docNotices: ledger([page, text, skill]) }), NOTICES_PATH);

    expect([res.status, res.body]).toEqual([
      200,
      {
        items: [
          {
            id: 'n-1',
            path: 'notes/plan.mdx',
            file: 'notes/plan.mdx',
            kind: 'both_kept',
            kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
            createdAt: '2026-10-20T12:00:00.000Z',
            lastAt: '2026-10-20T12:00:00.000Z',
            events: 1,
          },
          {
            id: 'n-2',
            path: 'config.yaml',
            file: 'config.yaml',
            kind: 'save_held',
            cause: 'not_utf8',
            createdAt: '2026-10-20T11:00:00.000Z',
            lastAt: '2026-10-20T11:00:00.000Z',
            events: 1,
          },
          {
            id: 'n-3',
            path: '__extskill__/demo',
            file: '~/.claude/skills/demo/SKILL.md',
            kind: 'both_kept',
            kept: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
            createdAt: '2026-10-20T10:00:00.000Z',
            lastAt: '2026-10-20T12:00:00.000Z',
            events: 1,
          },
        ],
        nextCursor: null,
      },
    ]);
  });

  test('pages the notices in the order the ledger lists them, resuming after the last one a page answered even when it was dismissed', async () => {
    const at = (id: string): DocNoticeWire => ({ ...NOTICE, id });
    const notices = [at('n-1'), at('n-2'), at('n-3'), at('n-4')];
    const cursorAfter = { at: Date.parse(NOTICE.createdAt), id: 3 };
    const docNotices = ledger(notices);
    const api = rig({ docNotices });

    const first = await callProcedure(api, `${NOTICES_PATH}?limit=2`);
    expect(first.status).toBe(200);
    expect((first.body as { items: DocNoticeWire[] }).items.map((notice) => notice.id)).toEqual([
      'n-4',
      'n-3',
    ]);
    const cursor = first.body?.nextCursor;
    if (typeof cursor !== 'string') throw new Error('The first page has no next cursor');

    notices[2] = at('gone');
    const second = await callProcedure(
      api,
      `${NOTICES_PATH}?limit=2&cursor=${encodeURIComponent(cursor)}`,
    );
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      items: [listed(notices[1]), listed(notices[0])],
      nextCursor: null,
    });
    expect(docNotices.list).toHaveBeenLastCalledWith({
      after: cursorAfter,
      limit: 3,
      includeTotalCount: false,
    });
  });

  test('includeTotalCount answers the ledger’s count of every notice on each page, and leaves count out when not asked', async () => {
    const at = (id: string): DocNoticeWire => ({ ...NOTICE, id });
    const docNotices = ledger([at('n-1'), at('gone'), at('n-3'), at('n-4'), at('n-5')]);
    const api = rig({ docNotices });

    const pages: { items: DocNoticeWire[]; nextCursor: string | null; totalCount?: number }[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`;
      const res = await callProcedure(
        api,
        `${NOTICES_PATH}?limit=2&includeTotalCount=true${query}`,
      );
      expect(res.status).toBe(200);
      const page = res.body as (typeof pages)[number];
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);

    const walked = pages.flatMap((page) => page.items).map((notice) => notice.id);
    expect(walked).toEqual(['n-5', 'n-4', 'n-3', 'n-1']);
    expect(pages.map((page) => page.totalCount)).toEqual([4, 4]);
    for (const query of ['', '?includeTotalCount=false']) {
      const res = await callProcedure(api, `${NOTICES_PATH}${query}`);
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('totalCount');
    }
    expect(docNotices.list).toHaveBeenLastCalledWith({
      after: undefined,
      limit: 51,
      includeTotalCount: false,
    });
  });

  test('a server without a ledger counts no notices when asked', async () => {
    const res = await callProcedure(
      rig({ docNotices: null }),
      `${NOTICES_PATH}?includeTotalCount=true`,
    );

    expect([res.status, res.body]).toEqual([200, { items: [], nextCursor: null, totalCount: 0 }]);
  });

  test.each([
    ['a malformed cursor', 'bm9wZQ'],
    ['a cursor of another list shape', encodeLocalListCursor(['codex-acp', 2])],
    ['a cursor from when notices paged by their row number', encodeLocalListCursor(3)],
    [
      'a time past the API’s last time, 9999-12-31T23:59:59.999Z',
      encodeLocalListCursor([Date.parse('9999-12-31T23:59:59.999Z') + 1, 3]),
    ],
  ])(
    '%s is refused before the ledger is read, not answered with the first page',
    async (_label, cursor) => {
      const docNotices = ledger();
      const res = await callProcedure(
        rig({ docNotices }),
        `${NOTICES_PATH}?cursor=${encodeURIComponent(cursor)}`,
      );

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
      expect(docNotices.list).not.toHaveBeenCalled();
    },
  );

  test('a limit past 100 is refused', async () => {
    const res = await callProcedure(rig({ docNotices: ledger() }), `${NOTICES_PATH}?limit=101`);

    expect(res.status).toBe(400);
  });

  test('a server without a ledger lists no notices and dismisses nothing', async () => {
    const api = rig({ docNotices: null });

    const listed = await callProcedure(api, NOTICES_PATH);
    const dismissed = await callProcedure(api, DISMISS_PATH, {
      body: { path: 'notes.md', id: 'n-1' },
    });

    expect([listed.status, listed.body]).toEqual([200, { items: [], nextCursor: null }]);
    expect([dismissed.status, dismissed.body]).toEqual([200, { dismissed: false }]);
  });

  test('a dismissal names the document by its full path and the notice, and reports whether one was removed', async () => {
    const docNotices = ledger();
    docNotices.dismiss.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const api = rig({ docNotices });

    const first = await callProcedure(api, DISMISS_PATH, {
      body: { path: 'notes/plan.mdx', id: 'n-1' },
    });
    const again = await callProcedure(api, DISMISS_PATH, {
      body: { path: 'config.yaml', id: 'n-2' },
    });

    expect([first.status, first.body]).toEqual([200, { dismissed: true }]);
    expect([again.status, again.body]).toEqual([200, { dismissed: false }]);
    expect(docNotices.dismiss.mock.calls).toEqual([
      ['notes/plan.mdx', 'n-1'],
      ['config.yaml', 'n-2'],
    ]);
  });

  test('a dismissal without a notice id is refused before the ledger is touched', async () => {
    const docNotices = ledger();
    const res = await callProcedure(rig({ docNotices }), DISMISS_PATH, {
      body: { path: 'notes.md' },
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(docNotices.dismiss).not.toHaveBeenCalled();
  });

  test('a request a page on another site sent is refused before the ledger is read', async () => {
    const docNotices = ledger();
    const res = await callProcedure(rig({ docNotices }), NOTICES_PATH, {
      incoming: peer(LOOPBACK_PEER, { 'sec-fetch-site': 'cross-site' }),
    });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(docNotices.list).not.toHaveBeenCalled();
  });
});

describe('document refresh', () => {
  test('passes full paths to the queued focus re-read and answers with only what it found', async () => {
    const refreshDocumentsFromDisk = vi.fn<RefreshDocumentsFromDisk>(async () => ({
      checked: 2,
      found: 1,
    }));
    const paths = [
      'notes/plan.mdx',
      'config.yaml',
      'notes/plan.md',
      'gone.md',
      `${'a'.repeat(1024)}.mdx`,
    ];
    const res = await callProcedure(rig({ refreshDocumentsFromDisk }), REFRESH_PATH, {
      body: { paths },
    });

    expect([res.status, res.body]).toEqual([200, { found: 1 }]);
    expect(refreshDocumentsFromDisk).toHaveBeenCalledWith(paths, 'focus');
  });

  test('an empty list is refused before anything is re-read', async () => {
    const refreshDocumentsFromDisk = vi.fn<RefreshDocumentsFromDisk>();
    const res = await callProcedure(rig({ refreshDocumentsFromDisk }), REFRESH_PATH, {
      body: { paths: [] },
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(refreshDocumentsFromDisk).not.toHaveBeenCalled();
  });

  test('a failed re-read answers 500 with no success body', async () => {
    const res = await callProcedure(
      rig({
        refreshDocumentsFromDisk: async () => {
          throw new Error('disk unavailable');
        },
      }),
      REFRESH_PATH,
      { body: { paths: ['a.md'] } },
    );

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(res.body).not.toHaveProperty('found');
  });
});

describe('write semantics', () => {
  test('a dismissal and a re-read run through the mutation gate and a listing does not', async () => {
    const runWithinWriteWaitBudget = vi.fn(<T>(fn: () => Promise<T>) => fn());
    const api = rig(
      { docNotices: ledger() },
      { semantics: { mutations: createMutationGate({ runWithinWriteWaitBudget }) } },
    );

    await callProcedure(api, NOTICES_PATH);
    expect(runWithinWriteWaitBudget).not.toHaveBeenCalled();
    await callProcedure(api, DISMISS_PATH, { body: { path: 'notes.md', id: 'n-1' } });
    await callProcedure(api, REFRESH_PATH, { body: { paths: ['a.md'] } });
    expect(runWithinWriteWaitBudget).toHaveBeenCalledTimes(2);
  });

  test('a single-file preview lists notices but refuses a dismissal and a re-read', async () => {
    const docNotices = ledger();
    const refreshDocumentsFromDisk = vi.fn<RefreshDocumentsFromDisk>();
    const api = rig({ docNotices, refreshDocumentsFromDisk }, { semantics: { singleFile: true } });

    const listed = await callProcedure(api, NOTICES_PATH);
    const dismissed = await callProcedure(api, DISMISS_PATH, {
      body: { path: 'notes.md', id: 'n-1' },
    });
    const refreshed = await callProcedure(api, REFRESH_PATH, { body: { paths: ['a.md'] } });

    expect(listed.status).toBe(200);
    for (const res of [dismissed, refreshed]) {
      expect([res.status, res.body]).toEqual([
        403,
        {
          defined: true,
          code: 'FORBIDDEN',
          message: SINGLE_FILE_PREVIEW_REFUSAL,
          data: { type: 'urn:openknowledge:error:forbidden' },
        },
      ]);
    }
    expect(docNotices.dismiss).not.toHaveBeenCalled();
    expect(refreshDocumentsFromDisk).not.toHaveBeenCalled();
  });

  test('a server that does not admit the document operations serves none of them', async () => {
    const api = rig({ docNotices: ledger() }, { storeBackedOperations: STORE_BACKED_OPERATIONS });
    const responses = [
      await callProcedure(api, NOTICES_PATH),
      await callProcedure(api, DISMISS_PATH, { body: { path: 'notes.md', id: 'n-1' } }),
      await callProcedure(api, REFRESH_PATH, { body: { paths: ['a.md'] } }),
    ];

    for (const res of responses) {
      expect([res.status, res.body]).toEqual([
        503,
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: STORE_BACKED_REFUSAL,
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
      ]);
    }
  });
});

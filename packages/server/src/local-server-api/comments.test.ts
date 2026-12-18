import { PAGE_CURSOR_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api';
import { afterAll, describe, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { STORE_BACKED_OPERATIONS } from '../local-server-api.ts';
import type { LocalCommentsApiDeps } from './comments.ts';
import { buildProcedureRig, callProcedure } from './procedure-rig.test-helper.ts';

const makeTempDir = createTempDirFactory(afterAll);

const MENTION_CANDIDATES_PATH = '/v1/local/comments/mention-candidates';

function rig(comments: LocalCommentsApiDeps) {
  const contentDir = makeTempDir('comments-procedures-');
  return buildProcedureRig({
    contentDir,
    comments,
    storeBackedOperations: new Set([
      ...STORE_BACKED_OPERATIONS,
      'local_comments_mentionCandidates_list',
    ]),
  });
}

describe('local mention candidates', () => {
  test('lists each candidate with the token that mentions them, and everyone the brain can name', async () => {
    const res = await callProcedure(
      rig({
        listMentionCandidates: async () => ({
          ok: true,
          candidates: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', email: null }],
          people: [
            { userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', removed: false },
            { userId: 'usr_8gone0000001', displayName: 'Jane Doe', removed: true },
          ],
          peopleComplete: true,
        }),
      }),
      MENTION_CANDIDATES_PATH,
    );
    expect([res.status, res.body]).toEqual([
      200,
      {
        nextCursor: null,
        items: [
          {
            userId: 'usr_7km2xp9qa4ls',
            displayName: 'Ada',
            email: null,
            mentionToken: '<@usr_7km2xp9qa4ls>',
          },
        ],
        people: [
          { userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', removed: false },
          { userId: 'usr_8gone0000001', displayName: 'Jane Doe', removed: true },
        ],
        peopleComplete: true,
      },
    ]);
  });

  test('lists known candidates and reports an incomplete directory without a workspace list', async () => {
    const res = await callProcedure(
      rig({
        listMentionCandidates: async () => ({
          ok: true,
          candidates: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', email: null }],
        }),
      }),
      MENTION_CANDIDATES_PATH,
    );
    expect([res.status, res.body]).toEqual([
      200,
      {
        nextCursor: null,
        items: [
          {
            userId: 'usr_7km2xp9qa4ls',
            displayName: 'Ada',
            email: null,
            mentionToken: '<@usr_7km2xp9qa4ls>',
          },
        ],
        people: [{ userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', removed: false }],
        peopleComplete: false,
      },
    ]);
  });

  test('pages names and mention tokens together, counting only eligible candidates', async () => {
    const candidates = Array.from({ length: 51 }, (_, index) => ({
      userId: `usr_7km2xp9qa4${String(index).padStart(2, '0')}`,
      displayName: 'Alex',
      email: null,
    }));
    const names = candidates.map(({ userId, displayName }) => ({
      userId,
      displayName,
      removed: false,
    }));
    const removed = { userId: 'usr_8gone0000001', displayName: 'Jane', removed: true };
    const api = rig({
      listMentionCandidates: async () => ({
        ok: true,
        candidates,
        people: [...names, removed],
        peopleComplete: true,
      }),
    });
    const first = await callProcedure(api, MENTION_CANDIDATES_PATH);
    const cursor = first.body?.nextCursor;
    if (typeof cursor !== 'string') throw new Error('The first page has no next cursor');
    const items = candidates.map((person) => ({ ...person, mentionToken: `<@${person.userId}>` }));
    expect(first.body).toEqual({
      items: items.slice(0, 50),
      nextCursor: cursor,
      people: [...names.slice(0, 50), removed],
      peopleComplete: true,
    });
    const last = await callProcedure(
      api,
      `${MENTION_CANDIDATES_PATH}?cursor=${encodeURIComponent(cursor)}&limit=1&includeTotalCount=true`,
    );
    expect(last.body).toEqual({
      items: items.slice(50),
      nextCursor: null,
      people: names.slice(50),
      peopleComplete: true,
      totalCount: 51,
    });
  });

  test('resumes at the original name and user ID after a rename or deletion', async () => {
    const first = { userId: 'usr_7km2xp9qa4ls', displayName: 'Ada', email: null };
    const second = { ...first, userId: 'usr_7km2xp9qa4lt' };
    const third = { ...first, userId: 'usr_7km2xp9qa4lu', displayName: 'Ada\u0000B' };
    let candidates = [first, second, third];
    const api = rig({ listMentionCandidates: async () => ({ ok: true, candidates }) });
    const opening = await callProcedure(api, `${MENTION_CANDIDATES_PATH}?limit=1`);
    expect(opening.body?.items).toEqual([expect.objectContaining(first)]);
    const cursor = opening.body?.nextCursor;
    if (typeof cursor !== 'string') throw new Error('The first page has no next cursor');
    const next = `${MENTION_CANDIDATES_PATH}?cursor=${encodeURIComponent(cursor)}&limit=1`;

    candidates = [second, third, { ...first, displayName: 'Zoe' }];
    const renamed = await callProcedure(api, next);
    expect(renamed.body?.items).toEqual([expect.objectContaining(second)]);

    candidates = [second, third];
    const deleted = await callProcedure(api, next);
    expect(deleted.body?.items).toEqual([expect.objectContaining(second)]);
  });

  test('bounds long name cursors and reports a stale cursor if the full key disappears', async () => {
    const prefix = '😀'.repeat(120);
    const first = { userId: 'usr_7km2xp9qa4ls', displayName: prefix, email: null };
    const second = { ...first, userId: 'usr_7km2xp9qa4lt', displayName: `${prefix}B` };
    let candidates = [first, second];
    const api = rig({ listMentionCandidates: async () => ({ ok: true, candidates }) });
    const opening = await callProcedure(api, `${MENTION_CANDIDATES_PATH}?limit=1`);
    const cursor = opening.body?.nextCursor;
    if (typeof cursor !== 'string') throw new Error('The first page has no next cursor');
    expect(cursor.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
    const next = `${MENTION_CANDIDATES_PATH}?cursor=${encodeURIComponent(cursor)}`;
    const resumed = await callProcedure(api, next);
    expect(resumed.body?.items).toEqual([expect.objectContaining(second)]);
    expect(resumed.body?.nextCursor).toBeNull();

    candidates = [second];
    const stale = await callProcedure(api, next);
    expect(stale.status).toBe(409);
    expect(stale.body?.code).toBe('CURSOR_STALE');
  });

  test('refuses malformed cursors and limits above 100', async () => {
    const api = rig({ listMentionCandidates: async () => ({ ok: true, candidates: [] }) });
    for (const query of ['cursor=bad', 'limit=101']) {
      expect((await callProcedure(api, `${MENTION_CANDIDATES_PATH}?${query}`)).status).toBe(400);
    }
  });

  test('returns an empty people list when the brain knows no candidates', async () => {
    const res = await callProcedure(
      rig({ listMentionCandidates: async () => ({ ok: true, candidates: [] }) }),
      MENTION_CANDIDATES_PATH,
    );
    expect(res.body).toStrictEqual({
      items: [],
      nextCursor: null,
      people: [],
      peopleComplete: false,
    });
  });
});

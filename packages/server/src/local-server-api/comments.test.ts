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
    skillsHome: contentDir,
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
        candidates: [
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
        candidates: [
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

  test('returns an empty people list when the brain knows no candidates', async () => {
    const res = await callProcedure(
      rig({ listMentionCandidates: async () => ({ ok: true, candidates: [] }) }),
      MENTION_CANDIDATES_PATH,
    );
    expect(res.body).toStrictEqual({ candidates: [], people: [], peopleComplete: false });
  });
});

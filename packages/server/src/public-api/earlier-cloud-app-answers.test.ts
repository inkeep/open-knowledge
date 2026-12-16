import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { implement } from '@orpc/server';
import { describe, expect, test } from 'vitest';
import { withEarlierCloudAppAnswer } from './earlier-cloud-app-answers.ts';
import { createPublicApiPolicyHandler } from './handler.ts';

const ACTIVE_ACCOUNT = {
  userId: 'usr_earlier_app',
  name: 'Ada Example',
  email: 'ada@example.com',
  createdAt: '2026-01-01T00:00:00.000Z',
  image: null,
  imageSource: null,
  companyDomain: null,
  deactivatedAt: null,
};

const DEACTIVATED_ACCOUNT = { ...ACTIVE_ACCOUNT, deactivatedAt: '2026-12-01T00:00:00.000Z' };

function handlerAnswering(account: typeof ACTIVE_ACCOUNT) {
  const os = implement({ me: { get: publicApiContract.me.get } });
  return createPublicApiPolicyHandler(os.router({ me: { get: os.me.get.handler(() => account) } }));
}

async function meAnswer(account: typeof ACTIVE_ACCOUNT, headers: Record<string, string>) {
  const response = await handlerAnswering(account).handle(
    new Request('http://127.0.0.1/v1/me', { headers }),
    {},
  );
  if (response === undefined) throw new Error('GET /v1/me did not match a procedure');
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

const RELEASED_CLOUD_DESKTOP = {
  'openknowledge-connection-type': 'desktop',
  'openknowledge-client-runtime': '0.90.0-cloud.29240',
};

describe('replies to Cloud desktop builds released before reply fields were sent as null', () => {
  test('an installed Cloud desktop app at 0.90.0-cloud.29240 gets its account without the null deactivatedAt', async () => {
    expect(await meAnswer(ACTIVE_ACCOUNT, RELEASED_CLOUD_DESKTOP)).toStrictEqual({
      userId: 'usr_earlier_app',
      name: 'Ada Example',
      email: 'ada@example.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      image: null,
      imageSource: null,
      companyDomain: null,
    });
  });

  test('the bundled background host, which names its version in openknowledge-cloud-app-version, gets the same shape', async () => {
    const answer = await meAnswer(ACTIVE_ACCOUNT, {
      'openknowledge-connection-type': 'desktop',
      'openknowledge-cloud-app-version': '0.90.0-cloud.29240',
    });
    expect(answer).not.toHaveProperty('deactivatedAt');
  });

  test('an earlier released Cloud desktop build is answered the same way', async () => {
    const answer = await meAnswer(ACTIVE_ACCOUNT, {
      ...RELEASED_CLOUD_DESKTOP,
      'openknowledge-client-runtime': '0.90.0-cloud.28656',
    });
    expect(answer).not.toHaveProperty('deactivatedAt');
  });

  test('a deactivated account keeps its deactivatedAt timestamp', async () => {
    expect(await meAnswer(DEACTIVATED_ACCOUNT, RELEASED_CLOUD_DESKTOP)).toStrictEqual(
      DEACTIVATED_ACCOUNT,
    );
  });

  test.for([
    [
      'the web app, even when its build carries a Cloud version',
      {
        'openknowledge-connection-type': 'browser',
        'openknowledge-client-runtime': '0.90.0-cloud.29240',
      },
    ],
    [
      'a Cloud desktop build after 0.90.0-cloud.29240',
      { ...RELEASED_CLOUD_DESKTOP, 'openknowledge-client-runtime': '0.90.0-cloud.29241' },
    ],
    [
      'a desktop build from source, whose version is unknown',
      { ...RELEASED_CLOUD_DESKTOP, 'openknowledge-client-runtime': '0.0.0-unknown' },
    ],
    ['an API client that names no app', {}],
    [
      'a caller that names an old version but no connection type',
      { 'openknowledge-client-runtime': '0.90.0-cloud.29240' },
    ],
  ] as const)('%s gets deactivatedAt as null', async ([, headers]) => {
    expect(await meAnswer(ACTIVE_ACCOUNT, headers)).toStrictEqual(ACTIVE_ACCOUNT);
  });
});

const SERVES = {
  history: true,
  comments: true,
  search: true,
  uploads: true,
  trash: false,
  deleteUndo: true,
  linkGraph: true,
  agentThreads: true,
  skillMoves: true,
};

const BRAIN_SERVER = {
  serverInstanceId: 'srv-earlier-app',
  runtimeVersion: '0.90.0',
  protocolVersion: 1,
  serves: SERVES,
  collaborationKeepAlive: null,
  uploadLimits: null,
  trashRetentionDays: null,
  editorOpenByteLimit: null,
};

async function answerTo(
  headers: Record<string, string>,
  operationId: string,
  answer: Record<string, unknown>,
) {
  const response = await withEarlierCloudAppAnswer(
    Response.json(answer),
    operationId,
    new Headers(headers),
  );
  return (await response.json()) as Record<string, unknown>;
}

describe('brain replies for Cloud desktop builds at or before 0.90.0-cloud.29240', () => {
  test('the brain server facts read to open a brain name agent activity as not served and leave out null limits', async () => {
    expect(await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_server_get', BRAIN_SERVER)).toStrictEqual(
      {
        serverInstanceId: 'srv-earlier-app',
        runtimeVersion: '0.90.0',
        protocolVersion: 1,
        serves: { ...SERVES, agentActivity: false },
        collaborationKeepAlive: null,
        editorOpenByteLimit: null,
      },
    );
  });

  test('limits the server sets are kept', async () => {
    const limited = { ...BRAIN_SERVER, trashRetentionDays: 30 };
    expect(await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_server_get', limited)).toMatchObject({
      trashRetentionDays: 30,
    });
  });

  test('a search leaves out null snippets and keeps the ones it found', async () => {
    const answer = await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_search', {
      items: [
        { kind: 'document', id: 'doc_a', path: 'a.md', title: 'A', snippet: null },
        { kind: 'document', id: 'doc_b', path: 'b.md', title: 'B', snippet: '… b …' },
      ],
    });
    expect(answer.items).toStrictEqual([
      { kind: 'document', id: 'doc_a', path: 'a.md', title: 'A' },
      { kind: 'document', id: 'doc_b', path: 'b.md', title: 'B', snippet: '… b …' },
    ]);
  });

  test('every setting leaves out a null changeBlocked', async () => {
    const answer = await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_settings_get', {
      settings: {
        'validation.links': {
          value: 'off',
          source: 'chosen',
          canChange: true,
          changeBlocked: null,
        },
        'content.attachmentFolderPath': {
          value: './{{filename}}.assets',
          source: 'default',
          canChange: true,
          changeBlocked: null,
        },
      },
    });
    expect(answer).toStrictEqual({
      settings: {
        'validation.links': { value: 'off', source: 'chosen', canChange: true },
        'content.attachmentFolderPath': {
          value: './{{filename}}.assets',
          source: 'default',
          canChange: true,
        },
      },
    });
  });

  test('a restore that recorded no summary leaves summary out', async () => {
    expect(
      await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_documents_versions_restore', {
        version: null,
        restoredAt: '2026-12-14T00:00:00.000Z',
        summary: null,
      }),
    ).toStrictEqual({ version: null, restoredAt: '2026-12-14T00:00:00.000Z' });
  });

  test('the web app gets the brain server facts as sent', async () => {
    expect(
      await answerTo(
        {
          'openknowledge-connection-type': 'browser',
          'openknowledge-client-runtime': '0.90.0-cloud.29240',
        },
        'brains_server_get',
        BRAIN_SERVER,
      ),
    ).toStrictEqual(BRAIN_SERVER);
  });
});

const BARE_TEXT_THREAD = {
  id: 'cth_earlier_app',
  target: { kind: 'text', quote: null, prefix: null, suffix: null },
  passage: { kind: 'lost', reason: null },
};

const QUOTED_TEXT_THREAD = {
  id: 'cth_quoted',
  target: { kind: 'text', quote: 'Ask for access', prefix: 'Please ', suffix: null },
  passage: { kind: 'found', from: 1, to: 15 },
};

describe('comment threads for Cloud desktop builds at or before 0.90.0-cloud.29240', () => {
  test.for([
    'brains_comments_get',
    'brains_comments_create',
    'brains_comments_update',
    'brains_comments_delete',
  ])('%s leaves out the null quote, prefix, suffix and reason', async (operationId) => {
    expect(await answerTo(RELEASED_CLOUD_DESKTOP, operationId, BARE_TEXT_THREAD)).toStrictEqual({
      id: 'cth_earlier_app',
      target: { kind: 'text' },
      passage: { kind: 'lost' },
    });
  });

  test('a thread list leaves out null target text on every thread and keeps saved text', async () => {
    const answer = await answerTo(RELEASED_CLOUD_DESKTOP, 'brains_comments_list', {
      items: [BARE_TEXT_THREAD, QUOTED_TEXT_THREAD],
      nextCursor: null,
    });
    expect(answer).toStrictEqual({
      items: [
        { id: 'cth_earlier_app', target: { kind: 'text' }, passage: { kind: 'lost' } },
        {
          id: 'cth_quoted',
          target: { kind: 'text', quote: 'Ask for access', prefix: 'Please ' },
          passage: { kind: 'found', from: 1, to: 15 },
        },
      ],
      nextCursor: null,
    });
  });

  test.for([
    [
      'a Cloud desktop build after 0.90.0-cloud.29240',
      { ...RELEASED_CLOUD_DESKTOP, 'openknowledge-client-runtime': '0.90.0-cloud.29241' },
    ],
    [
      'the web app',
      {
        'openknowledge-connection-type': 'browser',
        'openknowledge-client-runtime': '0.90.0-cloud.29240',
      },
    ],
  ] as const)('%s gets the null target text as sent', async ([, headers]) => {
    expect(await answerTo(headers, 'brains_comments_get', BARE_TEXT_THREAD)).toStrictEqual(
      BARE_TEXT_THREAD,
    );
  });
});

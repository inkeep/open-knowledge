import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { createPublicApiNodeHandler } from '../http/public-api-node.ts';
import { type LocalServerApiOptions, STORE_BACKED_OPERATIONS } from '../local-server-api.ts';
import { loggerFactory } from '../logger.ts';
import { SkillMoveScopeFailure } from '../skill-operation-refusal.ts';
import { MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES } from './machine-services.ts';
import { buildProcedureRig } from './procedure-rig.test-helper.ts';
import type { LocalSkillsApiDeps, SkillScopeMove } from './skills.ts';

const CONTENT_DIR = '/nonexistent-content';

function buildApi(
  skills: Partial<LocalSkillsApiDeps> = {},
  semantics: Partial<LocalServerApiOptions['semantics']> = {},
  storeBackedOperations: ReadonlySet<string> = MACHINE_STORE_BACKED_OPERATIONS_WITH_SKILL_STORES,
) {
  return buildProcedureRig({
    contentDir: CONTENT_DIR,
    skillsHome: CONTENT_DIR,
    skills,
    semantics,
    storeBackedOperations,
  });
}

async function post(
  api: ReturnType<typeof buildApi>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await api.app.fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function serve(api: ReturnType<typeof buildApi>) {
  const handle = createPublicApiNodeHandler(api, { log: loggerFactory.getLogger('test') });
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    client: createLocalApiClient({ origin: `http://127.0.0.1:${port}`, validation: 'full' }),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('detected', () => {
  const detected = async (
    listed: Awaited<ReturnType<LocalSkillsApiDeps['detected']>>,
    query = '',
  ) => {
    const response = await buildApi({ detected: async () => listed }).app.fetch(
      new Request(`http://127.0.0.1/v1/local/skills/detected${query}`),
    );
    return { status: response.status, body: await response.json() };
  };

  const skill = (path: string) => ({
    name: path.split('/').at(-1) ?? path,
    description: null,
    path,
    hosts: ['claude'],
    filePaths: ['SKILL.md'],
    plugin: null,
    outsideBrain: true,
  });

  test('answers the listed skills', async () => {
    expect(await detected([])).toEqual({ status: 200, body: { items: [], nextCursor: null } });
  });

  test('pages the skills by folder path', async () => {
    const listed = [skill('/h/c'), skill('/h/a'), skill('/h/b')];
    const first = await detected(listed, '?limit=2');
    expect(first.body.items.map(({ path }: { path: string }) => path)).toEqual(['/h/a', '/h/b']);
    const second = await detected(listed, `?limit=2&cursor=${first.body.nextCursor}`);
    expect(second.body).toEqual({ items: [skill('/h/c')], nextCursor: null });
  });

  test.for([
    ['deep', `/h/${'nested-folder/'.repeat(30)}`],
    ['Windows', `C:\\Users\\${'folder\\'.repeat(30)}`],
    ['non-ASCII', `/h/${'技能'.repeat(60)}/`],
  ] as const)('pages every skill when folder paths are %s', async ([, folder]) => {
    const paths = ['a', 'b', 'c'].map((name) => `${folder}${name}`);
    const listed = paths.map(skill);
    const read: string[] = [];
    let cursor: string | null = '';
    while (cursor !== null) {
      const page = await detected(listed, `?limit=1${cursor === '' ? '' : `&cursor=${cursor}`}`);
      expect(page.status).toBe(200);
      read.push(...page.body.items.map(({ path }: { path: string }) => path));
      cursor = page.body.nextCursor;
    }
    expect(read).toEqual(paths);
  });

  test('answers 400 for a cursor the list did not issue', async () => {
    expect(await detected([], '?cursor=not-a-cursor')).toMatchObject({
      status: 400,
      body: { code: 'BAD_REQUEST', data: { type: 'urn:openknowledge:error:invalid-request' } },
    });
  });

  test('answers 404 where the brain is not kept in a folder on this computer', async () => {
    expect(await detected(undefined)).toMatchObject({
      status: 404,
      body: { code: 'NOT_FOUND', data: { type: 'urn:openknowledge:error:not-found' } },
    });
  });

  test('a failed scan answers a JSON error without exposing the failure or suggesting a retry', async () => {
    const api = buildApi({
      detected: async () => {
        throw new Error('private scan details');
      },
    });
    const response = await api.app.fetch(new Request('http://127.0.0.1/v1/local/skills/detected'));

    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.has('retry-after')).toBe(false);
    expect(await response.json()).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: { type: 'urn:openknowledge:error:internal' },
    });
  });

  test('a file read answers 404 where no skill is detected', async () => {
    for (const listed of [undefined, []]) {
      const response = await buildApi({ detected: async () => listed }).app.fetch(
        new Request('http://127.0.0.1/v1/local/skills/detected/files?skillPath=%2Fetc&path=hosts'),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        code: 'NOT_FOUND',
        data: { type: 'urn:openknowledge:error:not-found' },
      });
    }
  });
});

describe('moveScope', () => {
  test('a session name alone credits the move without starting an agent run', async () => {
    const received: SkillScopeMove[] = [];
    const api = buildApi({
      moveScope: async (input) => {
        received.push(input);
        return { droppedLocations: [] };
      },
    });
    const result = await post(
      api,
      '/v1/local/skills/move-scope',
      { name: 'demo', fromScope: 'brain', toScope: 'global' },
      { 'openknowledge-session-name': 'Move <bot>', 'openknowledge-connection-type': 'cli' },
    );
    expect(result.status).toBe(200);
    expect(received).toEqual([
      {
        name: 'demo',
        fromScope: 'project',
        toScope: 'global',
        requestWriter: { connectionType: 'cli', sessionId: null, sessionName: 'Move bot' },
      },
    ]);
  });

  test('passes the agent named by the request headers and the request id to the move', async () => {
    const received: { input: SkillScopeMove; requestId: string | undefined }[] = [];
    const api = buildApi({
      moveScope: async (input, requestId) => {
        received.push({ input, requestId });
        return {
          droppedLocations: ['claude'],
          warnings: [
            { code: 'skill_import_record_not_moved', detail: 'The lock entry could not be moved.' },
          ],
        };
      },
    });

    const res = await post(
      api,
      '/v1/local/skills/move-scope',
      { name: 'demo', fromScope: 'brain', toScope: 'global', summary: 'promote' },
      {
        'openknowledge-session-name': 'Claude',
        'openknowledge-session-id': 'conn-1',
        'x-request-id': 'req-move-1',
      },
    );

    expect(res).toEqual({
      status: 200,
      body: {
        path: null,
        droppedLocations: ['claude'],
        warnings: [
          { code: 'skill_import_record_not_moved', detail: 'The lock entry could not be moved.' },
        ],
      },
    });
    expect(received).toEqual([
      {
        input: {
          name: 'demo',
          fromScope: 'project',
          toScope: 'global',
          summary: 'promote',
          agentId: 'conn-1',
          agentName: 'Claude',
          requestWriter: { connectionType: null, sessionId: 'conn-1', sessionName: 'Claude' },
        },
        requestId: 'req-move-1',
      },
    ]);
  });

  test('a move into the brain answers the folder it landed in and no warnings', async () => {
    const api = buildApi({
      moveScope: async () => ({ path: '.agents/skills/demo', droppedLocations: [] }),
    });

    const res = await post(api, '/v1/local/skills/move-scope', {
      name: 'demo',
      fromScope: 'global',
      toScope: 'brain',
    });

    expect(res).toEqual({
      status: 200,
      body: { path: '.agents/skills/demo', droppedLocations: [] },
    });
  });

  test.each([
    ['the scope value project', { name: 'demo', fromScope: 'project', toScope: 'global' }],
    ['a colorSeed', { name: 'demo', fromScope: 'brain', toScope: 'global', colorSeed: 'a' }],
    ['a clientName', { name: 'demo', fromScope: 'brain', toScope: 'global', clientName: 'a' }],
    [
      'a clientVersion',
      { name: 'demo', fromScope: 'brain', toScope: 'global', clientVersion: '1' },
    ],
    ['a label', { name: 'demo', fromScope: 'brain', toScope: 'global', label: 'a' }],
  ])('refuses %s with 400 before the move runs', async (_name, body) => {
    let moved = false;
    const api = buildApi({
      moveScope: async () => {
        moved = true;
        return { droppedLocations: [] };
      },
    });

    expect((await post(api, '/v1/local/skills/move-scope', body)).status).toBe(400);
    expect(moved).toBe(false);
  });

  test('a blank agent name answers a declared 400 that says nothing moved', async () => {
    let moved = false;
    const api = buildApi({
      moveScope: async () => {
        moved = true;
        return { droppedLocations: [] };
      },
    });

    const res = await post(
      api,
      '/v1/local/skills/move-scope',
      { name: 'demo', fromScope: 'brain', toScope: 'global' },
      { 'openknowledge-session-name': '   ' },
    );

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'BAD_REQUEST' });
    expect(res.body).not.toHaveProperty('data.reason');
    expect(moved).toBe(false);
  });

  test('a failure after the copy began keeps its move state on STORAGE_ERROR', async () => {
    const moved = {
      moveState: 'destination_retained',
      droppedLocations: ['agents'],
      sourceState: 'lossy',
    } as const;
    const api = buildApi({
      moveScope: () =>
        Promise.reject(
          new SkillMoveScopeFailure(500, 'Failed to move skill (source removal failed).', {
            reason: 'storage_error',
            detail: 'Inspect both locations before retrying.',
            ...moved,
          }),
        ),
    });

    const res = await post(api, '/v1/local/skills/move-scope', {
      name: 'demo',
      fromScope: 'brain',
      toScope: 'global',
    });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      code: 'STORAGE_ERROR',
      message:
        'Failed to move skill (source removal failed). Inspect both locations before retrying.',
      data: moved,
    });
  });

  test('a refusal whose detail is a code keeps it in data and the message to its human text', async () => {
    const api = buildApi({
      moveScope: () =>
        Promise.reject(
          new SkillMoveScopeFailure(400, 'The source and destination are the same directory.', {
            reason: 'invalid_request',
            detail: 'SAME_STORAGE',
            moveState: 'nothing_written',
            droppedLocations: [],
          }),
        ),
    });

    const res = await post(api, '/v1/local/skills/move-scope', {
      name: 'demo',
      fromScope: 'brain',
      toScope: 'global',
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'The source and destination are the same directory.',
      data: { detail: 'SAME_STORAGE', moveState: 'nothing_written' },
    });
  });

  test.each(['NAME_COLLISION', 'CONCURRENT_OPERATION'] as const)(
    'a step refused as %s answers that code and keeps the move state',
    async (code) => {
      const api = buildApi({
        moveScope: () =>
          Promise.reject(
            new SkillMoveScopeFailure(409, 'The copy could not be written.', {
              reason: 'conflict',
              code,
              moveState: 'nothing_written',
              droppedLocations: [],
            }),
          ),
      });

      const res = await post(api, '/v1/local/skills/move-scope', {
        name: 'demo',
        fromScope: 'brain',
        toScope: 'global',
      });

      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code,
        message: 'The copy could not be written.',
        data: { moveState: 'nothing_written', droppedLocations: [] },
      });
    },
  );

  test('a name collision answers 409 with its move state', async () => {
    const data = {
      reason: 'already_exists',
      moveState: 'nothing_written',
      droppedLocations: [],
      retentionLedger: 'unreadable',
    } as const;
    const api = buildApi({
      moveScope: () =>
        Promise.reject(
          new SkillMoveScopeFailure(409, 'A global skill named "demo" already exists.', data),
        ),
    });
    const served = await serve(api);
    try {
      const failure = await served.client.skills
        .moveScope({ name: 'demo', fromScope: 'brain', toScope: 'global' })
        .then(
          () => undefined,
          (error: unknown) => classifyPublicApiError(error),
        );
      expect(failure).toMatchObject({
        cause: 'DOCUMENT_ALREADY_EXISTS',
        status: 409,
        data: { moveState: 'nothing_written', droppedLocations: [], retentionLedger: 'unreadable' },
      });
    } finally {
      await served.close();
    }
  });
});

describe('admission', () => {
  const move = { name: 'demo', fromScope: 'brain', toScope: 'global' };

  test('a single-file preview refuses skill writes before they run', async () => {
    const api = buildApi({}, { singleFile: true });

    const res = await post(api, '/v1/local/skills/move-scope', move);

    expect(res).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
  });

  test('a server admitting only the brain operations refuses the machine skill operations', async () => {
    const api = buildApi({}, {}, STORE_BACKED_OPERATIONS);

    const res = await post(api, '/v1/local/skills/move-scope', move);

    expect(res).toMatchObject({ status: 503, body: { code: 'SERVICE_UNAVAILABLE' } });
  });

  test('external edits answer only loopback requests', async () => {
    const api = buildApi({
      editExternal: (input) => ({ path: `${input.path}/${input.name}/SKILL.md`, id: null }),
    });

    const edit = await post(api, '/v1/local/skills/open-external', {
      name: 'demo',
      path: '/elsewhere/demo',
    });
    expect(edit.status).toBe(403);

    const served = await serve(api);
    try {
      await expect(
        served.client.skills.openExternal({ name: 'demo', path: '/elsewhere/demo' }),
      ).resolves.toEqual({ path: '/elsewhere/demo/demo/SKILL.md', id: null });
    } finally {
      await served.close();
    }
  });
});

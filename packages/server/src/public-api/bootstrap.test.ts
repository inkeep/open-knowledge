import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { expect, test, vi } from 'vitest';
import { createBrainBootstrapPublicApi } from './bootstrap.ts';

function fixture() {
  const brainId = generateResourceId('brain');
  const bootstrap = vi.fn(() => ({
    projectId: brainId,
    collabUrl: 'ws://localhost:4000/collab',
    previewUrl: null,
    port: 4000,
    singleFile: false,
    runtimeProfile: 'store-backed' as const,
  }));
  const api = createBrainBootstrapPublicApi({
    projectId: brainId,
    acceptLocalAlias: true,
    authorize: async (request) =>
      request.headers.get('authorization') === 'Bearer bootstrap-secret'
        ? {
            outcome: 'resolved',
            context: { workspaceId: brainId, actor: { kind: 'principal', id: 'person' } },
            principal: { id: 'person', displayName: 'Person', source: 'local' },
          }
        : { outcome: 'refused' },
    bootstrap,
  });
  const request = (selected: string, credential?: string) =>
    api(
      new Request(`http://localhost:4000/v1/brains/${selected}/bootstrap`, {
        headers: {
          'openknowledge-connection-type': 'browser',
          ...(credential === undefined ? {} : { authorization: `Bearer ${credential}` }),
        },
      }),
    );
  return { brainId, bootstrap, request };
}

test('bootstrap uses the selected brain and fills absent connection facts with explicit values', async () => {
  const f = fixture();
  const response = await f.request('local', 'bootstrap-secret');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    projectId: f.brainId,
    projectName: null,
    collabUrl: 'ws://localhost:4000/collab',
    previewUrl: null,
    port: 4000,
    singleFile: false,
    runtimeProfile: 'store-backed',
    searchProvider: null,
    commentsProvider: null,
    suspendHiddenCollaboration: false,
    collabLiveness: null,
    agentThreads: null,
    serverSkillMoves: false,
    account: null,
    localIdentity: null,
  });
  expect(f.bootstrap).toHaveBeenCalledWith(expect.any(Request), {
    id: 'person',
    displayName: 'Person',
    source: 'local',
  });
});

test('a refused caller cannot read bootstrap identity or connection information', async () => {
  const f = fixture();
  expect((await f.request('local', 'wrong')).status).toBe(401);
  expect(f.bootstrap).not.toHaveBeenCalled();
});

test('bootstrap cannot read a different brain on a local server', async () => {
  const f = fixture();
  expect((await f.request(generateResourceId('brain'), 'bootstrap-secret')).status).toBe(404);
  expect(f.bootstrap).not.toHaveBeenCalled();
});

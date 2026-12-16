import {
  brainPublicApiRoute,
  createPublicApiClient,
  FOLDER_SYNC_PROTOCOL,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { concretePath } from '../../server/src/public-api/concrete-path.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';
import {
  type ServedAnswer,
  servedAnswerOf,
  undeclaredParts,
} from './local-declared-answer.test-helper.ts';

const CAPABILITIES = 'brains_folderSync_capabilities_get';

const CLOUD_FOLDER_SYNC = listPublicApiProcedures({
  brains: { folderSync: publicApiContract.brains.folderSync },
});

async function answered(url: string, method: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(
    url,
    asCli({
      method,
      ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

test('openknowledge start serves only the folder sync capabilities check, as its local API reference lists', async () => {
  const rig = await bootFolderHostRig({ 'a.md': '# A\n' });
  try {
    await rig.host.opening;
    const observed: { readonly operationId: string; readonly answer: ServedAnswer }[] = [];
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: rig.url,
      fetch: async (url, init) => {
        const response = await fetch(url, asCli(init));
        const route = brainPublicApiRoute(init.method ?? 'GET', new URL(url).pathname);
        if (route !== undefined)
          observed.push({
            operationId: route.operationId,
            answer: await servedAnswerOf(response.clone()),
          });
        return response;
      },
    });
    const brainId = rig.host.localBrain.project.projectId;

    expect(await api.brains.folderSync.capabilities.get({ brainId })).toEqual({
      protocol: FOLDER_SYNC_PROTOCOL,
      operations: [],
    });
    expect(observed.map(({ operationId }) => operationId)).toEqual([CAPABILITIES]);
    expect(
      observed.flatMap(({ operationId, answer }) => undeclaredParts(operationId, answer)),
    ).toEqual([]);

    const reference = await fetch(`${rig.url}/v1/local/openapi.json`, asCli());
    expect(reference.status).toBe(200);
    const document = (await reference.json()) as {
      paths: Record<string, Record<string, { operationId?: string }>>;
    };
    const listed = Object.values(document.paths).flatMap((operations) =>
      Object.values(operations).flatMap(({ operationId }) =>
        operationId?.startsWith('brains_folderSync_') ? [operationId] : [],
      ),
    );
    expect(listed).toEqual([CAPABILITIES]);

    const unknownRoute = await answered(`${rig.url}/v1/brains/${brainId}/no-such-route`, 'GET');
    expect(unknownRoute.status).toBe(404);
    const unserved = CLOUD_FOLDER_SYNC.filter(({ route }) => route.operationId !== CAPABILITIES);
    expect(unserved).toHaveLength(11);
    const answers = await Promise.all(
      unserved.map(async ({ route }) => ({
        operationId: route.operationId,
        ...(await answered(
          `${rig.url}${concretePath(route.path).replace(/\/v1\/brains\/[^/]+/, `/v1/brains/${brainId}`)}`,
          route.method,
        )),
      })),
    );
    expect(answers).toEqual(
      unserved.map(({ route }) => ({ operationId: route.operationId, ...unknownRoute })),
    );
  } finally {
    await rig.close();
  }
}, 60_000);

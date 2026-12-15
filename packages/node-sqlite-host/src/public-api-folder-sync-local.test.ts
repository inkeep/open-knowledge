import {
  brainPublicApiRoute,
  causeOf,
  classifyPublicApiError,
  createPublicApiClient,
  isCauseCode,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { expect, test } from 'vitest';
import { asCli } from './connection-type.test-helper.ts';
import { bootFolderHostRig } from './folder-host-rig.test-helper.ts';
import {
  type ServedAnswer,
  servedAnswerOf,
  undeclaredParts,
} from './local-declared-answer.test-helper.ts';

type LocalAnswer =
  | 'capabilities'
  | 'answered'
  | 'not_supported'
  | 'manifest_incomplete'
  | `other: ${string}`;

const DIGEST = `sha256:${'0'.repeat(64)}`;
const deletion = {
  operationId: 'delete-a',
  kind: 'document_delete' as const,
  dependsOn: [],
  guards: [],
  path: 'a.md',
  item: {
    resource: { kind: 'document' as const, itemId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01' },
    expected: { kind: 'snapshot' as const, version: 'v0' },
  },
};
const review = { reviewId: 'review-1', reviewRevision: 0, safetyGeneration: 0, policyVersion: 1 };

function documentedAnswer(description: string): LocalAnswer {
  if (description.includes('`501` `NOT_IMPLEMENTED`')) return 'not_supported';
  if (description.includes('`409` `FOLDER_SYNC_MANIFEST_INCOMPLETE`')) return 'manifest_incomplete';
  if (description.includes('an empty `operations` list')) return 'capabilities';
  return 'answered';
}

async function answerOf(call: () => Promise<unknown>): Promise<LocalAnswer> {
  try {
    const output = (await call()) as { protocol?: unknown; operations?: unknown };
    return output.protocol !== undefined &&
      Array.isArray(output.operations) &&
      output.operations.length === 0
      ? 'capabilities'
      : 'answered';
  } catch (error) {
    if (error instanceof ORPCError && error.defined) {
      if (error.code === 'NOT_IMPLEMENTED') return 'not_supported';
      if (error.code === 'FOLDER_SYNC_MANIFEST_INCOMPLETE') return 'manifest_incomplete';
      if (isCauseCode(error.code) && causeOf(error.code)?.status === 409) return 'answered';
    }
    return `other: ${JSON.stringify(classifyPublicApiError(error))} ${String(error)}`;
  }
}

test('the served local API reference describes the folder sync outcomes on openknowledge start', async () => {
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
    const folderSync = api.brains.folderSync;
    const brainId = rig.host.localBrain.project.projectId;
    const binding = await folderSync.bindings.register({
      brainId,
      clientBindingId: 'client-1',
      protocol: 1,
    });
    const bound = { brainId, bindingId: binding.bindingId, incarnationId: binding.incarnationId };
    const staged = await folderSync.batches.stage({
      ...bound,
      ...review,
      idempotencyKey: 'stage-1',
      manifestHash: DIGEST,
      operationCount: 1,
    });
    const batch = { ...bound, batchId: staged.id };

    const answers: Record<string, LocalAnswer> = {
      'brains.folderSync.capabilities.get': await answerOf(() =>
        folderSync.capabilities.get({ brainId }),
      ),
      'brains.folderSync.bindings.register': await answerOf(() =>
        folderSync.bindings.register({ brainId, clientBindingId: 'client-1', protocol: 1 }),
      ),
      'brains.folderSync.bindings.snapshot.get': await answerOf(() =>
        folderSync.bindings.snapshot.get({ ...bound, subjects: [], renames: [] }),
      ),
      'brains.folderSync.batches.register': await answerOf(() =>
        folderSync.batches.register({
          ...bound,
          ...review,
          idempotencyKey: 'register-1',
          operations: [deletion],
        }),
      ),
      'brains.folderSync.batches.stage': await answerOf(() =>
        folderSync.batches.stage({
          ...bound,
          ...review,
          idempotencyKey: 'stage-1',
          manifestHash: DIGEST,
          operationCount: 1,
        }),
      ),
      'brains.folderSync.batches.pages.add': await answerOf(() =>
        folderSync.batches.pages.add({ ...batch, page: 0, operations: [deletion] }),
      ),
      'brains.folderSync.batches.finalize': await answerOf(() =>
        folderSync.batches.finalize({ ...batch, manifestHash: DIGEST }),
      ),
      'brains.folderSync.batches.get': await answerOf(() =>
        folderSync.batches.get({ brainId, bindingId: batch.bindingId, batchId: batch.batchId }),
      ),
      'brains.folderSync.batches.execute': await answerOf(() =>
        folderSync.batches.execute({ ...batch, operationId: 'delete-a', operationHash: DIGEST }),
      ),
      'brains.folderSync.batches.seal': await answerOf(() =>
        folderSync.batches.seal({ ...batch, manifestHash: DIGEST }),
      ),
      'brains.folderSync.batches.acknowledge': await answerOf(() =>
        folderSync.batches.acknowledge({ ...batch, manifestHash: DIGEST, summaryDigest: DIGEST }),
      ),
      'brains.folderSync.bindings.replace': await answerOf(() =>
        folderSync.bindings.replace({ ...bound, clientBindingId: 'client-1' }),
      ),
    };

    const reference = await fetch(`${rig.url}/v1/local/openapi.json`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(reference.status).toBe(200);
    const document = (await reference.json()) as {
      paths: Record<string, Record<string, { operationId?: string; description?: string }>>;
    };
    const textOf = new Map<string, string>();
    for (const operations of Object.values(document.paths))
      for (const operation of Object.values(operations))
        if (operation.operationId !== undefined)
          textOf.set(operation.operationId, operation.description ?? '');
    const described = Object.fromEntries(
      listPublicApiProcedures({ brains: { folderSync: publicApiContract.brains.folderSync } }).map(
        ({ path, route }) => {
          const description = textOf.get(route.operationId);
          expect(description, route.operationId).toBeTruthy();
          return [path.join('.'), documentedAnswer(description ?? '')];
        },
      ),
    );

    expect(answers).toEqual(described);
    expect([...new Set(observed.map(({ operationId }) => operationId))].sort()).toEqual(
      listPublicApiProcedures({ brains: { folderSync: publicApiContract.brains.folderSync } })
        .map(({ route }) => route.operationId)
        .sort(),
    );
    expect(
      observed.flatMap(({ operationId, answer }) => undeclaredParts(operationId, answer)),
    ).toEqual([]);
  } finally {
    await rig.close();
  }
}, 60_000);

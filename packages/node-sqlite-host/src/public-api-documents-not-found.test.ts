import { generateResourceId } from '@inkeep/openknowledge-core';
import {
  classifyPublicApiError,
  createPublicApiClient,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const OTHER_BRAIN = '99999999-9999-4999-8999-999999999999';

type ContractModule = typeof import('../../core/src/public-api/contract.ts');
type PublicApiModule = typeof import('@inkeep/openknowledge-core/public-api');

let rig: FolderHostRig;
let brainId: string;
let origin: string;

beforeAll(async () => {
  rig = await bootFolderHostRig({ 'alpha.md': '# Alpha\n' });
  brainId = rig.host.localBrain.project.projectId;
  origin = rig.url;
}, 60_000);

afterAll(async () => {
  await rig?.close();
});

async function publicApiBuiltFromThePreviousContract(): Promise<PublicApiModule> {
  vi.resetModules();
  vi.doMock('../../core/src/public-api/contract.ts', async () => {
    const actual = await vi.importActual<ContractModule>('../../core/src/public-api/contract.ts');
    const { documents } = actual.publicApiContract.brains;
    return {
      ...actual,
      publicApiContract: {
        ...actual.publicApiContract,
        brains: {
          ...actual.publicApiContract.brains,
          documents: {
            get: documents.get.errors({ NOT_FOUND: {} }),
            lookup: documents.lookup.errors({ NOT_FOUND: {} }),
            content: {
              get: documents.content.get.errors({ NOT_FOUND: {} }),
              lookup: documents.content.lookup.errors({ NOT_FOUND: {} }),
            },
          },
        },
      },
    };
  });
  try {
    return await import('@inkeep/openknowledge-core/public-api');
  } finally {
    vi.doUnmock('../../core/src/public-api/contract.ts');
    vi.resetModules();
  }
}

function notFoundCalls(api: PublicApiClient) {
  const missingId = generateResourceId('document');
  return [
    {
      call: () => api.brains.documents.get({ brainId, documentId: missingId }),
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    },
    {
      call: () => api.brains.documents.lookup({ brainId, path: 'missing.md' }),
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    },
    {
      call: () => api.brains.documents.content.get({ brainId, documentId: missingId }),
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    },
    {
      call: () => api.brains.documents.content.lookup({ brainId, path: 'missing.md' }),
      resource: 'document',
      type: 'urn:openknowledge:error:doc-not-found',
    },
    {
      call: () => api.brains.documents.lookup({ brainId: OTHER_BRAIN, path: 'alpha.md' }),
      resource: 'brain',
      type: 'urn:openknowledge:error:unknown-brain',
    },
    {
      call: () => api.brains.documents.content.lookup({ brainId: OTHER_BRAIN, path: 'alpha.md' }),
      resource: 'brain',
      type: 'urn:openknowledge:error:unknown-brain',
    },
  ] as const;
}

async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

test('the folder host names the missing document or brain, and leaves an unmatched route unnamed', async () => {
  for (const { call, resource, type } of notFoundCalls(
    createPublicApiClient({ connection: { connectionType: 'cli' }, validation: 'full', origin }),
  )) {
    expect(classifyPublicApiError(await rejection(call))).toEqual({
      kind: 'not-found',
      source: 'api',
      code: 'NOT_FOUND',
      status: 404,
      defined: true,
      data: { resource, type },
    });
  }
  const route = await fetch(`${origin}/v1/brains/${brainId}/documents/absent/unknown`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(route.status).toBe(404);
  expect(await route.json()).toEqual({
    defined: false,
    code: 'NOT_FOUND',
    message: 'Route not found',
    data: { type: 'urn:openknowledge:error:not-found' },
  });
});

test('a client built from the contract before not-found answers named a resource still reads them as not found', async () => {
  const previous = await publicApiBuiltFromThePreviousContract();
  const { get, lookup, content } = previous.publicApiContract.brains.documents;
  for (const procedure of [get, lookup, content.get, content.lookup])
    expect(procedure['~orpc'].errorMap.NOT_FOUND).toEqual({});
  expect(previous.classifyPublicApiError).not.toBe(classifyPublicApiError);

  for (const { call, resource, type } of notFoundCalls(
    previous.createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin,
    }),
  )) {
    const error = await rejection(call);
    expect(previous.classifyPublicApiError(error)).toEqual({
      kind: 'not-found',
      source: 'api',
      code: 'NOT_FOUND',
      status: 404,
      defined: true,
      data: { resource, type },
    });
    expect(previous.publicApiResponseIssueFields(error)).toEqual([]);
  }
}, 30_000);

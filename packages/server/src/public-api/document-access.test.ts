import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  BrainActionDeniedError,
  classifyPublicApiError,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError, os } from '@orpc/server';
import { expect, it, vi } from 'vitest';
import type { DocumentRequestAccess } from '../brain-action-authority.ts';
import { asCli } from '../connection-type.test-helper.ts';
import { apiCallFailed } from '../mcp/brain/federated/relay.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { createDocumentAccessPublicApi } from './document-access.ts';
import type { DocumentAccessService } from './document-access-service.ts';
import type { BrainCallSemanticsOptions } from './family.ts';

const projectId = '11111111-1111-4111-8111-111111111111';
const documentId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';

function fixture(
  semantics?: BrainCallSemanticsOptions['semantics'],
  resourceAccess?: DocumentRequestAccess,
) {
  let path = storedDocumentPath('guide.md');
  let exists = true;
  const owner = {
    kind: 'member',
    user: { id: 'owner', name: 'Owner', image: null, email: 'owner@example.test' },
    role: 'owner',
    via: 'project',
    direct: null,
  } as const;
  const guest = {
    kind: 'guest',
    user: { id: 'guest-a', name: 'Guest', image: null, email: 'guest-a@example.test' },
    role: 'viewer',
    via: 'document',
    direct: { role: 'viewer', etag: '"guest-share"' },
  } as const;
  const list = vi.fn<DocumentAccessService['list']>(async () => ({
    documentId,
    generalAccess: 'restricted',
    project: { audience: 'restricted', inheritedCount: 1 },
    items: [owner],
    etag: '"setting"',
    nextCursor: null,
  }));
  const get = vi.fn<DocumentAccessService['get']>(async (input) => {
    if (input.userId !== owner.user.id)
      throw new ORPCError('NOT_FOUND', { message: 'Document access not found' });
    return owner;
  });
  const change = vi.fn<DocumentAccessService['change']>(async () => ({
    projectId,
    deliveries: [
      { deliveryId: '44444444-4444-4444-8444-444444444444', projectId, status: 'pending' },
    ],
    entries: [guest],
  }));
  const removeAccess = vi.fn<DocumentAccessService['remove']>(async (input) => {
    if (input.userId === 'stranger')
      throw new ORPCError('NOT_FOUND', { message: 'Document access not found' });
    return {
      projectId,
      deliveries: [
        { deliveryId: '55555555-5555-4555-8555-555555555555', projectId, status: 'pending' },
      ],
      entries: [guest],
    };
  });
  const setGeneralAccess = vi.fn<DocumentAccessService['setGeneralAccess']>(async (input) => ({
    projectId,
    deliveries: [
      { deliveryId: '66666666-6666-4666-8666-666666666666', projectId, status: 'pending' },
    ],
    documentId: input.documentId,
    generalAccess: input.generalAccess,
    etag: '"setting-2"',
  }));
  const serve = createDocumentAccessPublicApi({
    projectId,
    semantics,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: projectId, actor: { kind: 'principal', id: 'owner' } },
      documentAccessService: { list, get, change, remove: removeAccess, setGeneralAccess },
      ...(resourceAccess === undefined ? {} : { resourceAccess }),
    }),
    registry: {
      idForPath: (candidate) => (candidate === path ? parseDocId(documentId) : undefined),
      pathForId: (id) => (id === documentId ? path : undefined),
    },
    documents: { exists: (candidate) => exists && candidate === path },
  });
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.example.test',
    fetch: (url, init) => serve(new Request(url, asCli(init))),
  });
  return {
    api,
    serve,
    list,
    get,
    change,
    removeAccess,
    setGeneralAccess,
    rename(next: DocumentPath) {
      path = next;
    },
    remove() {
      exists = false;
    },
  };
}

it('answers one person with the row the list gives them, and not found for anyone it does not list', async () => {
  const f = fixture();
  const page = await f.api.brains.documents.access.list({ brainId: projectId, documentId });
  const entry = await f.api.brains.documents.access.get({
    brainId: projectId,
    documentId,
    userId: 'owner',
  });
  expect(entry).toEqual(page.items[0]);
  expect(entry.accessFrom).toBe('brain');
  expect(f.get).toHaveBeenCalledWith({ documentId, userId: 'owner' });
  const response = await f.serve(
    new Request(
      `https://cloud.example.test/v1/brains/${projectId}/documents/${documentId}/access/stranger`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    ),
  );
  expect(response.status).toBe(404);
});

it('refuses another brain and a missing file before the sharing service', async () => {
  const f = fixture();
  await expect(
    f.api.brains.documents.access.get({ brainId: otherId, documentId, userId: 'owner' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.get).not.toHaveBeenCalled();
  f.remove();
  await expect(
    f.api.brains.documents.access.get({ brainId: projectId, documentId, userId: 'owner' }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.get).not.toHaveBeenCalled();
});

it('answers a file guest the missing-brain body for sharing of a file it does not hold, and the sharing not-found on its own file', async () => {
  const guest = fixture(undefined, {
    scope: 'documents',
    grantedDocumentIds: new Set([documentId]),
    documentAccess: {
      assertRequestCurrent() {},
      requireDocument: async (id: string) => ({ documentId: id, assertCurrent() {} }),
    },
  });
  const member = fixture();
  const read = async (serve: typeof guest.serve, path: string, method = 'GET') => {
    const response = await serve(
      new Request(`https://cloud.example.test/v1/brains/${projectId}/documents/${path}`, {
        method,
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    return { status: response.status, body: await response.text() };
  };
  const missingBrain = {
    status: 404,
    body: JSON.stringify({
      code: 'NOT_FOUND',
      message: 'Project not found',
      data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
    }),
  };
  expect(await read(guest.serve, `${otherId}/access`)).toEqual(missingBrain);
  expect(await read(guest.serve, `${otherId}/access/owner`)).toEqual(missingBrain);
  expect(await read(guest.serve, `${otherId}/access/stranger?ifMatch=%22old%22`, 'DELETE')).toEqual(
    missingBrain,
  );
  const entryMissing = {
    status: 404,
    body: JSON.stringify({
      code: 'NOT_FOUND',
      message: 'Document access not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    }),
  };
  expect(await read(guest.serve, `${documentId}/access/stranger`)).toEqual(entryMissing);
  expect(
    await read(guest.serve, `${documentId}/access/stranger?ifMatch=%22old%22`, 'DELETE'),
  ).toEqual(entryMissing);
  expect(
    await read(member.serve, `${documentId}/access/stranger?ifMatch=%22old%22`, 'DELETE'),
  ).toEqual(entryMissing);
  guest.remove();
  expect(await read(guest.serve, `${documentId}/access/stranger`)).toEqual(missingBrain);
  const revoked = fixture(undefined, {
    scope: 'documents',
    grantedDocumentIds: new Set([documentId]),
    documentAccess: {
      assertRequestCurrent() {},
      requireDocument: async () => {
        throw new BrainActionDeniedError('permission', { permission: 'can_view' });
      },
    },
  });
  expect(await read(revoked.serve, `${documentId}/access/stranger`)).toEqual(missingBrain);
  expect(await read(member.serve, `${otherId}/access`)).toEqual({
    status: 404,
    body: JSON.stringify({
      code: 'NOT_FOUND',
      message: 'Document access was not found.',
      data: { type: 'urn:openknowledge:error:not-found' },
    }),
  });
});

it('serves typed list and both grant mutation shapes through the same document ID', async () => {
  const f = fixture();
  const page = await f.api.brains.documents.access.list({ brainId: projectId, documentId });
  expect(page.items[0]?.role).toBe('owner');
  expect(f.list).toHaveBeenCalledWith({ documentId, limit: 50, includeTotalCount: false });
  expect(page).not.toHaveProperty('revision');
  const added = await f.api.brains.documents.access.add({
    brainId: projectId,
    documentId,
    grants: [{ userId: 'guest-a', role: 'viewer' }],
  });
  const publicGuest = {
    kind: 'guest',
    user: { id: 'guest-a', name: 'Guest', image: null, email: 'guest-a@example.test' },
    role: 'viewer',
    direct: { role: 'viewer', etag: '"guest-share"' },
    accessFrom: 'document',
  };
  expect(added).toEqual({ items: [publicGuest] });
  expect(f.change).toHaveBeenLastCalledWith({
    kind: 'add',
    documentId,
    grants: [{ userId: 'guest-a', role: 'viewer' }],
  });
  const removed = await f.api.brains.documents.access.remove({
    params: { brainId: projectId, documentId, userId: 'guest-a' },
    query: { ifMatch: '"guest-share"' },
  });
  expect(removed).toEqual(publicGuest);
  expect(f.removeAccess).toHaveBeenLastCalledWith({
    kind: 'remove',
    targetMissing: false,
    documentId,
    userId: 'guest-a',
    ifMatch: '"guest-share"',
  });
  expect(
    await f.api.brains.documents.access.update({
      brainId: projectId,
      documentId,
      ifMatch: '"setting"',
      generalAccess: 'workspace',
    }),
  ).toEqual({ brainId: projectId, documentId, generalAccess: 'workspace', etag: '"setting-2"' });
  expect(f.setGeneralAccess).toHaveBeenLastCalledWith({
    kind: 'general',
    documentId,
    ifMatch: '"setting"',
    generalAccess: 'workspace',
  });
});

it('keeps stable-ID sharing after rename and refuses deleted or foreign files before the CP service', async () => {
  const f = fixture();
  f.rename(storedDocumentPath('moved/renamed.md'));
  await expect(
    f.api.brains.documents.access.list({ brainId: projectId, documentId }),
  ).resolves.toMatchObject({ documentId });
  f.list.mockClear();
  await expect(
    f.api.brains.documents.access.list({ brainId: projectId, documentId: otherId }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  f.remove();
  await expect(
    f.api.brains.documents.access.list({ brainId: projectId, documentId }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.list).not.toHaveBeenCalled();
  await expect(
    f.api.brains.documents.access.update({
      brainId: projectId,
      documentId,
      ifMatch: '"setting"',
      generalAccess: 'workspace',
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.setGeneralAccess).not.toHaveBeenCalled();
  await f.api.brains.documents.access.update({
    brainId: projectId,
    documentId,
    ifMatch: '"setting"',
    generalAccess: 'restricted',
  });
  expect(f.setGeneralAccess).toHaveBeenLastCalledWith({
    kind: 'general',
    documentId,
    ifMatch: '"setting"',
    generalAccess: 'restricted',
    targetMissing: true,
  });
});

it('lets a sharing manager request retained access on a deleted file for cleanup', async () => {
  const f = fixture();
  f.remove();
  const page = await f.api.brains.documents.access.list({
    brainId: projectId,
    documentId,
    includeDeleted: true,
  });
  expect(page.etag).toBe('"setting"');
  expect(f.list).toHaveBeenCalledWith(expect.objectContaining({ documentId, targetMissing: true }));
  const person = await f.api.brains.documents.access.get({
    brainId: projectId,
    documentId,
    userId: 'owner',
    includeDeleted: true,
  });
  expect(person).toEqual(page.items[0]);
  expect(f.get).toHaveBeenCalledWith({ documentId, userId: 'owner', targetMissing: true });
});

it('refuses a different brain binding without invoking the trusted sharing closure', async () => {
  const f = fixture();
  await expect(
    f.api.brains.documents.access.list({ brainId: otherId, documentId }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.list).not.toHaveBeenCalled();
});

it.each([
  ['FORBIDDEN', 403, 'FORBIDDEN', undefined, { code: 'forbidden', retryable: false }],
  [
    'CONCURRENT_OPERATION',
    409,
    'CONFLICT',
    { reason: 'busy' },
    { code: 'concurrent-operation', retryable: true },
  ],
  [
    'CURSOR_STALE',
    409,
    'CONFLICT',
    { reason: 'cursor_stale' },
    {
      code: 'cursor-stale',
      retryable: false,
      message: expect.stringContaining('restart list from the first page'),
    },
  ],
  [
    'UNAUTHORIZED',
    401,
    'UNAUTHORIZED',
    undefined,
    { code: 'connection-unauthorized', retryable: false },
  ],
  [
    'SERVICE_UNAVAILABLE',
    503,
    'SERVICE_UNAVAILABLE',
    undefined,
    { code: 'api-unavailable', retryable: true },
  ],
] as const)(
  'preserves a typed %s refusal through HTTP and MCP',
  async (code, status, legacyCode, legacyData, relayed) => {
    const f = fixture();
    const message =
      code === 'CURSOR_STALE'
        ? 'Document access changed. Discard the cursor and restart list from the first page.'
        : code === 'UNAUTHORIZED'
          ? 'Sign in again to manage document access.'
          : 'Wait, then read current access before retrying a change.';
    f.list.mockRejectedValue(new ORPCError(code, { message }));
    const response = await f.serve(
      new Request(
        `https://cloud.example.test/v1/brains/${projectId}/documents/${documentId}/access`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      ),
    );
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body).toMatchObject({ code, message });
    expect(body.data ?? {}).not.toHaveProperty('reason');
    const error = await f.api.brains.documents.access.list({ brainId: projectId, documentId }).then(
      () => {
        throw new Error('Expected sharing refusal');
      },
      (refused: unknown) => refused,
    );
    expect(classifyPublicApiError(error)).toMatchObject({ code: legacyCode });
    if (legacyData) expect(classifyPublicApiError(error)).toMatchObject({ data: legacyData });
    expect(apiCallFailed(error, true).structuredContent.error).toMatchObject(relayed);
  },
);

it('preserves a typed SHARING_CONFLICT refusal of a change through HTTP and MCP', async () => {
  const f = fixture();
  const message = 'Wait, then read current access before retrying a change.';
  f.setGeneralAccess.mockRejectedValue(new ORPCError('SHARING_CONFLICT', { message }));
  const error = await f.api.brains.documents.access
    .update({
      brainId: projectId,
      documentId,
      ifMatch: '"setting"',
      generalAccess: 'workspace',
    })
    .then(
      () => {
        throw new Error('Expected sharing refusal');
      },
      (refused: unknown) => refused,
    );
  expect(error).toMatchObject({ code: 'SHARING_CONFLICT', message });
  expect(classifyPublicApiError(error)).toMatchObject({
    code: 'CONFLICT',
    data: { reason: 'sharing_conflict' },
  });
  expect(apiCallFailed(error, true).structuredContent.error).toMatchObject({
    code: 'sharing-conflict',
    retryable: false,
  });
});

it('serializes a stale share removal as a typed 412 with the current etag', async () => {
  const f = fixture();
  const message = 'The share changed.';
  f.removeAccess.mockRejectedValue(
    new ORPCError('PRECONDITION_FAILED', { message, data: { etag: '"current"' } }),
  );
  const response = await f.serve(
    new Request(
      `https://cloud.example.test/v1/brains/${projectId}/documents/${documentId}/access/guest-a?ifMatch=%22stale%22`,
      { method: 'DELETE', headers: { 'openknowledge-connection-type': 'cli' } },
    ),
  );
  expect(response.status).toBe(412);
  expect(await response.json()).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message,
    data: { etag: '"current"' },
  });
  expect(f.removeAccess).toHaveBeenCalledWith(expect.objectContaining({ ifMatch: '"stale"' }));
});

it('serializes a stale general access change as a typed 412 with the current etag', async () => {
  const f = fixture();
  const message = 'The setting changed.';
  f.setGeneralAccess.mockRejectedValue(
    new ORPCError('PRECONDITION_FAILED', { message, data: { etag: '"current"' } }),
  );
  const response = await f.serve(
    new Request(
      `https://cloud.example.test/v1/brains/${projectId}/documents/${documentId}/access`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ ifMatch: '"stale"', generalAccess: 'workspace' }),
      },
    ),
  );
  expect(response.status).toBe(412);
  const body = await response.json();
  expect(body).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message,
    data: { etag: '"current"' },
  });
  expect(body).not.toHaveProperty('data.currentRevision');
});

it('honors the shared runtime guard before invoking access mutations', async () => {
  const semantics = os.errors({ FORBIDDEN: {} }).middleware(({ errors }) => {
    throw errors.FORBIDDEN({ message: 'Runtime writes disabled' });
  });
  const f = fixture(semantics);
  await expect(
    f.api.brains.documents.access.add({
      brainId: projectId,
      documentId,
      grants: [{ userId: 'guest-a', role: 'viewer' }],
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(f.change).not.toHaveBeenCalled();
});

it('forwards a missing target only for authorized orphan grant removal', async () => {
  const f = fixture();
  f.remove();
  await f.api.brains.documents.access.remove({
    params: { brainId: projectId, documentId, userId: 'guest-a' },
    query: { ifMatch: '"guest-share"' },
  });
  expect(f.removeAccess).toHaveBeenCalledWith({
    kind: 'remove',
    documentId,
    userId: 'guest-a',
    ifMatch: '"guest-share"',
    targetMissing: true,
  });
  await expect(
    f.api.brains.documents.access.add({
      brainId: projectId,
      documentId,
      grants: [{ userId: 'guest-a', role: 'viewer' }],
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.change).not.toHaveBeenCalled();
  expect(f.removeAccess).toHaveBeenCalledTimes(1);
});

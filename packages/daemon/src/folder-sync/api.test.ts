import { describe, expect, test } from 'vitest';
import { createAuthenticatedTransport } from '../transport.ts';
import { createFolderSyncApi, failureOf } from './api.ts';

const URL_OF_BRAIN = 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111';

function refusedWith(
  status: number,
  code: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return createFolderSyncApi(
    URL_OF_BRAIN,
    createAuthenticatedTransport(
      URL_OF_BRAIN,
      async () => ({ authorization: 'Bearer test' }),
      async () =>
        Response.json({ defined: true, code, message: 'refused', data }, { status, headers }),
    ),
  );
}

async function failureFrom(
  status: number,
  code: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  try {
    await refusedWith(status, code, data, headers).capabilities();
  } catch (error) {
    return failureOf(error);
  }
  throw new Error('the refused request resolved');
}

describe('a folder sync request the cloud refuses for brain access', () => {
  test('says when the workspace being read-only is the only thing blocking it', async () => {
    expect(
      await failureFrom(409, 'WORKSPACE_READ_ONLY', {
        permission: 'can_edit',
        reasons: ['workspace_read_only'],
      }),
    ).toEqual({ kind: 'forbidden', onlyWorkspaceReadOnly: true });
  });

  test.each([
    [
      'a missing role',
      403,
      'INSUFFICIENT_ROLE',
      { permission: 'can_edit', reasons: ['insufficient_role'] },
    ],
    [
      'a read-only workspace and a missing role together',
      409,
      'WORKSPACE_READ_ONLY',
      { permission: 'can_edit', reasons: ['workspace_read_only', 'insufficient_role'] },
    ],
    ['no reasons', 403, 'FORBIDDEN', {}],
  ])('is not read-only-only for %s', async (_case, status, code, data) => {
    expect(await failureFrom(status, code, data)).toEqual({
      kind: 'forbidden',
      onlyWorkspaceReadOnly: false,
    });
  });
});

describe('a folder sync operation whose predecessor is not applied', () => {
  test.each([
    ['still pending, with Retry-After', { 'retry-after': '2' }, true],
    ['refused, without Retry-After', {}, false],
  ])('is retryable only while the predecessor is %s', async (_case, headers, retryable) => {
    expect(await failureFrom(409, 'FOLDER_SYNC_DEPENDENCY_PENDING', {}, headers)).toMatchObject({
      kind: 'refused',
      reason: 'dependency_pending',
      retryable,
    });
  });
});

describe('a folder sync request the cloud answers with a 404', () => {
  async function notFoundFailure(data: Record<string, unknown>) {
    const api = createFolderSyncApi(
      URL_OF_BRAIN,
      createAuthenticatedTransport(
        URL_OF_BRAIN,
        async () => ({ authorization: 'Bearer test' }),
        async () =>
          Response.json(
            { defined: true, code: 'NOT_FOUND', message: 'not found', data },
            { status: 404 },
          ),
      ),
    );
    try {
      await api.capabilities();
    } catch (error) {
      return failureOf(error);
    }
    throw new Error('the request resolved');
  }

  test('reads a brain the account cannot see as lost access, never as a missing item', async () => {
    expect(await notFoundFailure({ resource: 'brain' })).toEqual({
      kind: 'forbidden',
      onlyWorkspaceReadOnly: false,
    });
  });

  test('keeps a missing item as missing', async () => {
    expect(await notFoundFailure({ resource: 'document' })).toEqual({
      kind: 'missing',
      resource: 'document',
    });
  });
});

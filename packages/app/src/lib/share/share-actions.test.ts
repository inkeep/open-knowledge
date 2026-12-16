import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { shareFailureOf } from './share-actions';

async function revocationAnswered(status: number, code: string): Promise<unknown> {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, 'Refused by the test server.'),
  });
  return api.workspaces.invitations.delete({ workspaceId: 'w-1', invitationId: 'inv-1' }).then(
    () => expect.unreachable('the revocation resolved'),
    (error: unknown) => error,
  );
}

test('a revocation answered 503 under a code this build does not know may have applied', async () => {
  expect(shareFailureOf(await revocationAnswered(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'))).toEqual({
    kind: 'unanswered',
  });
});

test('a revocation answered 503 as the service being unavailable did not apply', async () => {
  expect(shareFailureOf(await revocationAnswered(503, 'SERVICE_UNAVAILABLE'))).toEqual({
    kind: 'failed',
  });
});

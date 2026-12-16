import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { classifyWorkspaceActionFailure } from './workspace-action-failure';

async function removalFailure(code: string, data: unknown, status = 409) {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  });
  const error = await api.workspaces.companyDomains
    .remove({ workspaceId: 'w-1', domain: 'acme.test' })
    .then(
      () => expect.unreachable('the refused removal resolved'),
      (failure: unknown) => failure,
    );
  return classifyWorkspaceActionFailure(error, () => undefined);
}

test.each([
  [
    'a rule refusal this app knows',
    'refused',
    'TEAM_WORKSPACE_REQUIRED',
    { reasons: ['team_workspace_required'] },
  ],
  [
    'a refusal a later release added that lists no reasons',
    'busy',
    'CONFLICT',
    { reason: 'domains_paused', retryable: false },
  ],
  ['a conflict that carries no refusal', 'busy', 'CONFLICT', undefined],
])('a conflict answering %s ends %s', async (_, kind, code, data) => {
  expect(await removalFailure(code, data)).toEqual({ kind });
});

test('a removal answered 503 under a code this build does not know may have applied', async () => {
  expect(await removalFailure('A_CODE_THIS_BUILD_DOES_NOT_KNOW', undefined, 503)).toEqual({
    kind: 'unanswered',
  });
});

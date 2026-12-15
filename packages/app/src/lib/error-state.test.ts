import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { resolveErrorMessage } from './error-state';

const VIEW_ONLY =
  'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.';

async function refusalFor(reason: 'permission' | 'superseded'): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: async () =>
      publicApiError(403, 'FORBIDDEN', 'Forbidden', {
        reason,
        permission: 'can_edit',
        retryable: reason === 'superseded',
      }),
  });
  return client.brains.documents
    .create({ brainId: 'project-1', path: 'notes.md', content: '' })
    .catch((error: unknown) => error);
}

test('a refusal for a missing edit permission says the person can only view', async () => {
  expect(resolveErrorMessage(await refusalFor('permission'), 'fallback')).toBe(VIEW_ONLY);
});

test('a refusal because access changed during the request does not say the person can only view', async () => {
  expect(resolveErrorMessage(await refusalFor('superseded'), 'fallback')).not.toBe(VIEW_ONLY);
});

import { test } from 'vitest';
import { exerciseTrashDeleteStopsAtFirstFailure } from './file-tree-delete-window.test-helper';

test('a desktop delete into the trash stops at the first refusal, shows its reason, and names what came back', async () => {
  await exerciseTrashDeleteStopsAtFirstFailure('response');
});

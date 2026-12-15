import { test } from 'vitest';
import { exerciseTrashDeleteStopsAtFirstFailure } from './file-tree-delete-window.test-helper';

test('a desktop delete into the trash stops at a disconnect, keeps the completed delete, and says it could not confirm the rest', async () => {
  await exerciseTrashDeleteStopsAtFirstFailure('disconnect');
});

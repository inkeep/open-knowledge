import { test } from 'vitest';

test('package setup fails before collection', () => {
  throw new Error('The failed setup admitted its file');
});

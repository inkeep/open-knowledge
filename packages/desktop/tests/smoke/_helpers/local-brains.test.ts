import { expect, test } from 'vitest';
import { resolvePickedPathForIndex } from '../../../src/main/dialog-helpers.ts';
import { pickedFoldersEnv } from './local-brains';

test('each folder picker call in a run answers the next picked folder, and calls past the last answer the last', () => {
  const { OK_DESKTOP_TEST_PICKED_PATH: picked } = pickedFoldersEnv(
    '/brains/first',
    '/brains/second, with a comma',
  );

  expect([0, 1, 2].map((call) => resolvePickedPathForIndex(picked, call))).toEqual([
    '/brains/first',
    '/brains/second, with a comma',
    '/brains/second, with a comma',
  ]);
});

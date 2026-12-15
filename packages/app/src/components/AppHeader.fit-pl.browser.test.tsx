import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the macOS Beta header fits at its minimum in Polish', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'pl', beta: true });
});

import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the macOS Beta header fits at its minimum in Russian', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'ru', beta: true });
});

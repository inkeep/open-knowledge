import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the macOS Beta header fits at its minimum in Spanish', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'es', beta: true });
});

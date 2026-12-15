import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the right-to-left macOS header clears the left window reserve', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'ar' });
});

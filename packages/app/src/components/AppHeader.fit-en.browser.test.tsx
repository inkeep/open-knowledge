import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the Linux header fits at its minimum in English', async () => {
  await expectHeaderFits({ platform: 'linux', locale: 'en' });
});

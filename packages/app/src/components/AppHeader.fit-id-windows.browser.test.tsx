import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the Windows header fits at its minimum in Indonesian', async () => {
  await expectHeaderFits({ platform: 'win32', locale: 'id' });
});

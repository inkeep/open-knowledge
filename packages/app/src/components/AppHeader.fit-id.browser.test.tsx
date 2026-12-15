import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the macOS header fits at its minimum in Indonesian', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'id' });
});

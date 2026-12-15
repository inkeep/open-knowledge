import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the Windows Beta header fits and names its controls in the pseudolocale', async () => {
  await expectHeaderFits({ platform: 'win32', locale: 'pseudo', beta: true });
});

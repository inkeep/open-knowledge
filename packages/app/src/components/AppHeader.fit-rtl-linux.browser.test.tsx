import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';
import { ARABIC_HEADER_FONT } from './header-font.test-helper';

test('the right-to-left Linux header clears the right window reserve', async () => {
  await expectHeaderFits({ platform: 'linux', locale: 'ar' }, ARABIC_HEADER_FONT);
});

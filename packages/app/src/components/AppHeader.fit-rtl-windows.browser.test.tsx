import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';
import { ARABIC_HEADER_FONT } from './header-font.test-helper';

test('the right-to-left Windows header clears the right window reserve', async () => {
  await expectHeaderFits({ platform: 'win32', locale: 'ar' }, ARABIC_HEADER_FONT);
});

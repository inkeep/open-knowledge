import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';
import { BENGALI_HEADER_FONT } from './header-font.test-helper';

test('the Linux Beta header fits at its minimum in Bengali', async () => {
  await expectHeaderFits({ platform: 'linux', locale: 'bn', beta: true }, BENGALI_HEADER_FONT);
});

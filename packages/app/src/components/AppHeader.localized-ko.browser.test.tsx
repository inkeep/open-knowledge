import { test } from 'vitest';
import { expectHeaderNamesAndLanguage, expectMenuTargetSizes } from './app-header-fit.test-helper';

test('the Windows shell sets Korean as the document language and localizes the header names', async () => {
  await expectHeaderNamesAndLanguage({ platform: 'win32', locale: 'ko' });
});

test('on Windows in Korean every drawn menu button is at least 24px wide and tall', async () => {
  await expectMenuTargetSizes({ platform: 'win32', locale: 'ko' });
});

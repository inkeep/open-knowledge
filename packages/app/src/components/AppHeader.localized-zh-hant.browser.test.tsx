import { test } from 'vitest';
import { expectHeaderNamesAndLanguage } from './app-header-fit.test-helper';

test('the Linux shell sets Traditional Chinese as the document language and localizes the header names', async () => {
  await expectHeaderNamesAndLanguage({ platform: 'linux', locale: 'zh-Hant' });
});

import { test } from 'vitest';
import { expectHeaderNamesAndLanguage } from './app-header-fit.test-helper';

test('the Windows shell sets Simplified Chinese as the document language and localizes the header names', async () => {
  await expectHeaderNamesAndLanguage({ platform: 'win32', locale: 'zh-Hans' });
});

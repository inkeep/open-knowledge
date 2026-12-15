import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the Windows Beta header fits at its minimum in Hindi', async () => {
  await expectHeaderFits(
    { platform: 'win32', locale: 'hi', beta: true },
    {
      family: 'Noto Sans Devanagari',
      file: new URL(
        './__fixtures__/header-test-fonts/NotoSansDevanagari-Regular.otf',
        import.meta.url,
      ),
      script: /\p{Script=Devanagari}/u,
      unicodeRange: 'U+0900-097F',
    },
  );
});

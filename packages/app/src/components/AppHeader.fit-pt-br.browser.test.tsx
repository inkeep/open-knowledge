import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the Linux Beta header fits and names its controls in Brazilian Portuguese', async () => {
  await expectHeaderFits({ platform: 'linux', locale: 'pt-BR', beta: true });
});

import { test } from 'vitest';
import { expectHeaderFits } from './app-header-fit.test-helper';

test('the macOS Beta header fits and names its controls in French', async () => {
  await expectHeaderFits({ platform: 'darwin', locale: 'fr', beta: true });
});

import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../../test-support/vitest.base.ts';
import InstallOutcomeReporter from './tests/e2e/install-outcome.test-helper.ts';

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    include: ['tests/e2e/cli-linux-e2e.ts'],
    reporters: ['default', new InstallOutcomeReporter()],
  },
});

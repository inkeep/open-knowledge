import { EXEMPTIONS_FILE } from '../browser-storage-forms.mjs';

export const ROUND_READS = {
  test: './no-direct-capability-read.uncached.test.mjs',
  reads:
    'the capability-read fixture and fixture config used by global setup, and the config and rule registry loaded by path',
  include: [
    'lint-plugins/ok-rules/__fixtures__/oxlint.fixtures.json',
    'lint-plugins/ok-rules/__fixtures__/no-direct-capability-read.fixture.tsx',
    EXEMPTIONS_FILE,
  ],
  roots: ['oxlint.config.ts', 'lint-plugins/ok-rules/index.mjs'],
};

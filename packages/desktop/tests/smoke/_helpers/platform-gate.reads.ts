import {
  isTestOnlySourceFile,
  TEST_ONLY_SOURCE_SUFFIXES,
} from '../../../../../test-support/test-only-source-file.mjs';

export const SMOKE_SPEC_DIR_URL = new URL('..', import.meta.url);
export const PRIVATE_SPEC_INFIX = '.private.';
const OK_ROOT_URL = new URL('../../../../../', import.meta.url);
const SMOKE_SPEC_DIR = SMOKE_SPEC_DIR_URL.href.slice(OK_ROOT_URL.href.length, -1);

export const ROUND_READS = {
  test: './platform-gate.test.ts',
  reads:
    'every public desktop smoke Playwright suite under the smoke tree, from which it derives platform gates',
  include: TEST_ONLY_SOURCE_SUFFIXES.filter((suffix) =>
    isTestOnlySourceFile(suffix, 'playwright'),
  ).map((suffix) => `${SMOKE_SPEC_DIR}/**/*${suffix}`),
  exclude: [`${SMOKE_SPEC_DIR}/**/*${PRIVATE_SPEC_INFIX}*`],
};

import {
  isTestOnlySourceFile,
  TEST_ONLY_SOURCE_SUFFIXES,
} from '../../../../../test-support/test-only-source-file.mjs';

export const SMOKE_SPEC_DIR_URL = new URL('..', import.meta.url);
export const DESKTOP_PLAYWRIGHT_CONFIG_URL = new URL(
  '../../../playwright.config.ts',
  import.meta.url,
);
const OK_ROOT_URL = new URL('../../../../../', import.meta.url);
const okRelative = (url: URL): string => url.href.slice(OK_ROOT_URL.href.length).replace(/\/$/, '');

const SMOKE_SPEC_GLOBS = TEST_ONLY_SOURCE_SUFFIXES.filter((suffix) =>
  isTestOnlySourceFile(suffix, 'playwright'),
).map((suffix) => `${okRelative(SMOKE_SPEC_DIR_URL)}/*${suffix}`);

export const ROUND_READS = {
  test: './parse-timeouts.test.ts',
  reads:
    'every desktop smoke Playwright suite, which it parses for timeout budgets, with the modules whose constants their named imports read, and the desktop Playwright config whose outer timeout it reads',
  roots: SMOKE_SPEC_GLOBS,
  include: [...SMOKE_SPEC_GLOBS, okRelative(DESKTOP_PLAYWRIGHT_CONFIG_URL)],
};

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { okVitestBase } from '../test-support/vitest.base.ts';

const docsRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  ...okVitestBase,
  test: {
    ...okVitestBase.test,
    globalSetup: [
      ...okVitestBase.test.globalSetup,
      fileURLToPath(new URL('./scripts/generate-code-pages.ts', import.meta.url)),
    ],
    env: { ...okVitestBase.test.env, NEXT_PUBLIC_SITE_URL: '' },
    css: false,
    server: { deps: { inline: [/fumadocs-ui/] } },
    exclude: [...okVitestBase.test.exclude, '**/*.real-source.test.ts'],
  },
  resolve: {
    ...okVitestBase.resolve,
    alias: [
      { find: /^@\/\.source(?=$|\/)/, replacement: `${docsRoot}.source` },
      { find: /^@\//, replacement: `${docsRoot}src/` },
    ],
  },
});

import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import svgr from 'vite-plugin-svgr';
import { defineConfig, type ViteUserConfig } from 'vitest/config';
import { okVitestBase, withSharedWorkers } from '../../test-support/vitest.base.ts';
import { mermaidLayoutPlugin } from './src/build/mermaid-layout-plugin.ts';
import { RENDERER_DEDUPE } from './vite.dedupe.ts';
import { APP_SVGR_OPTIONS } from './vite.svgr.ts';

// `@lingui/{react,core}/macro` only run under the build's Babel macro pass; a
// plain transpile leaves the specifiers pointing at modules that throw
// ("Cannot find package 'babel-plugin-macros'") the moment they load. The bun
// test runner sidestepped this with a `[test] preload` resolver that redirects
// both macro specifiers to an English-passthrough runtime shim
// (`tests/lingui-macro-shim.tsx`); the same shim is what the real macro renders
// once the `en` catalog is active, so component behaviour tests stay valid.
// Replicated here as a resolve alias so the vitest transform sees the shim, not
// the macro entrypoints — a byte-faithful stand-in for the retired preload.
const linguiMacroShim = fileURLToPath(new URL('./tests/lingui-macro-shim.tsx', import.meta.url));
const srcDir = fileURLToPath(new URL('./src/', import.meta.url));

const idbPreloadPath = fileURLToPath(
  new URL('./tests/integration/idb-preload.ts', import.meta.url),
);
const brainScopeResetSetup = fileURLToPath(
  new URL('./tests/foundation/brain-scope-reset.setup.ts', import.meta.url),
);
const animationFrameSetup = fileURLToPath(
  new URL('./tests/foundation/animation-frame.setup.ts', import.meta.url),
);
const keyedFileChangeRetriesSetup = fileURLToPath(
  new URL('./tests/foundation/keyed-file-change-retries.setup.ts', import.meta.url),
);
const serverAuthorityRegistrySetup = fileURLToPath(
  new URL('../../test-support/server-authority-registry.setup.ts', import.meta.url),
);

const browserCacheRoot =
  process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Caches')
    : process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : process.env.XDG_CACHE_HOME || join(homedir(), '.cache');

export const appVitestConfig = {
  ...okVitestBase,
  publicDir: false,
  plugins: [mermaidLayoutPlugin(), ...okVitestBase.plugins, react(), svgr(APP_SVGR_OPTIONS)],
  resolve: {
    ...okVitestBase.resolve,
    alias: [
      { find: '@lingui/react/macro', replacement: linguiMacroShim },
      { find: '@lingui/core/macro', replacement: linguiMacroShim },
      { find: /^@\//, replacement: srcDir },
    ],
    // Single-instance resolution for React/Yjs/ProseMirror/CodeMirror — the
    // same list the renderer build dedupes. Multiple physical copies break
    // `instanceof` checks and Yjs's constructor-identity guard.
    dedupe: [...RENDERER_DEDUPE],
  },
  test: {
    ...okVitestBase.test,
    env: {
      ...okVitestBase.test.env,
      PLAYWRIGHT_BROWSERS_PATH:
        process.env.PLAYWRIGHT_BROWSERS_PATH || join(browserCacheRoot, 'ms-playwright'),
    },
    exclude: [
      ...okVitestBase.test.exclude,
      'public/excalidraw-assets/**',
      '.excalidraw-assets-staging-*',
    ],
    setupFiles: [
      ...okVitestBase.test.setupFiles,
      idbPreloadPath,
      animationFrameSetup,
      brainScopeResetSetup,
      keyedFileChangeRetriesSetup,
      serverAuthorityRegistrySetup,
    ],
    globalSetup: [
      ...okVitestBase.test.globalSetup,
      fileURLToPath(new URL('./scripts/compile-i18n-catalogs.ts', import.meta.url)),
    ],
  },
} satisfies ViteUserConfig;

export const APP_ISOLATED_TEST_FILES: readonly string[] = [
  'src/lib/asset-link.unanswered-read.test.ts',
  'src/lib/collaboration-liveness.test.ts',
];

export default defineConfig(
  withSharedWorkers(appVitestConfig, {
    root: new URL('./', import.meta.url),
    pool: 'forks',
    isolated: APP_ISOLATED_TEST_FILES,
  }),
);

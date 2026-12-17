import { renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type RendererViteConfig } from 'electron-vite';
import svgr from 'vite-plugin-svgr';
import { injectAppVersionEnv } from '../app/src/build/app-version';
import { chromeTokensVitePlugin } from '../app/src/build/chrome-tokens-vite-plugin';
import { mermaidLayoutPlugin } from '../app/src/build/mermaid-layout-plugin.ts';
import { prepaintScriptPlugin } from '../app/src/build/prepaint-script-plugin';
import { RENDERER_DEDUPE } from '../app/vite.dedupe';
import { rendererHtmlInput } from '../app/vite.entries';
import { devDomFreeParserAliasPlugin } from '../app/vite.parser';
import { rendererTransforms } from '../app/vite.renderer-transforms';
import { rendererShikiShimAliases } from '../app/vite.shiki-shims';
import { APP_SVGR_OPTIONS } from '../app/vite.svgr';
import {
  checkedBuild,
  compiledBuildId,
  desktopBuildInputs,
} from './scripts/desktop-build-config.ts';

injectAppVersionEnv();

/**
 * electron-vite config.
 *
 * Renderer section mirrors `packages/app/vite.config.ts` (React + React Compiler
 * + dedupe list for prosemirror/codemirror/yjs/react) minus its `hocuspocusPlugin`,
 * because Electron's utility process owns Hocuspocus — the renderer just connects
 * to `ws://localhost:<utility-port>/collab` via `window.okDesktop.config.collabUrl`.
 *
 * No `configFile: false` is needed in the renderer block: electron-vite resolves
 * its own config from cwd (the desktop package) and does NOT recurse into
 * `${root}/vite.config.ts` for the renderer. `root: ../app` controls module
 * resolution roots, not config discovery.
 *
 * electron-vite 6.x accepts Vite 8 as a peer dep (no bundled internal copy), so
 * the renderer now runs against the same Vite 8 + rolldown instance as
 * `packages/app`.
 */

const appRoot = resolve(__dirname, '../app');
const developmentRenderer: RendererViteConfig = {
  root: appRoot,
  plugins: [
    mermaidLayoutPlugin(),
    devDomFreeParserAliasPlugin(),
    chromeTokensVitePlugin({ globalsCssPath: resolve(appRoot, 'src/globals.css') }),
    ...prepaintScriptPlugin(),
    svgr(APP_SVGR_OPTIONS),
    ...rendererTransforms(),
  ],
  resolve: {
    alias: [
      { find: '@', replacement: resolve(appRoot, 'src') },
      ...rendererShikiShimAliases(appRoot),
    ],
    dedupe: [...RENDERER_DEDUPE],
  },
  build: {
    rolldownOptions: {
      input: rendererHtmlInput(appRoot),
    },
  },
  server: {
    watch: {
      ignored: ['**/content/**', '**/playwright-report/**', '**/test-results/**'],
    },
  },
};

export default defineConfig(({ command, mode }) => {
  const intent = mode === 'oss' ? 'self' : 'official';
  const inputs = desktopBuildInputs(command, intent, process.env);
  const { manifest } = checkedBuild(intent, inputs, '0'.repeat(64));
  const variant = manifest.rawVariant ?? manifest.slot;
  return {
    main: {
      plugins: [
        {
          name: 'desktop-build-manifest',
          writeBundle(options) {
            const main = resolve(options.dir ?? 'out/main');
            const { bytes } = checkedBuild(
              intent,
              inputs,
              compiledBuildId(main, resolve(__dirname, '../cli/dist')),
            );
            const path = resolve(main, 'desktop-build.json');
            writeFileSync(path + '.tmp', bytes, 'utf8');
            renameSync(path + '.tmp', path);
          },
        },
      ],
      define: {
        __OK_DESKTOP_VARIANT__: JSON.stringify(variant),
        __OK_UPDATE_ELIGIBILITY__: JSON.stringify(manifest.updates),
        __OK_CLOUD_ORIGIN__: JSON.stringify(manifest.embeddedOrigin ?? ''),
        __OK_BUILD_SHA__: JSON.stringify(manifest.buildSha ?? ''),
        __OK_SIMULATE_OFFLINE__: JSON.stringify(manifest.simulateOffline ? '1' : ''),
      },
      build: {
        externalizeDeps: true,
        sourcemap: 'hidden',
        rolldownOptions: {
          external: ['node-pty'],
          input: {
            index: resolve(__dirname, 'src/main/entry.ts'),
            'app-main': resolve(__dirname, 'src/main/index.ts'),
            'uninstall-result-window': resolve(
              __dirname,
              'src/main/desktop-uninstall-result-window.ts',
            ),
            'utility/server-entry': resolve(__dirname, 'src/utility/server-entry.ts'),
            'utility/pty-host': resolve(__dirname, 'src/utility/pty-host-entry.ts'),
            'utility/agent-host': resolve(__dirname, 'src/utility/agent-host/entry.ts'),
            'utility/convert-host': resolve(__dirname, 'src/utility/convert-host.ts'),
            'utility/slide-admission': resolve(__dirname, 'src/utility/slide-admission-host.ts'),
            'utility/brain-file-admission': resolve(
              __dirname,
              'src/utility/brain-file-admission-host.ts',
            ),
            'utility/chat-attachment-source': resolve(
              __dirname,
              'src/utility/chat-attachment-source-host.ts',
            ),
            'utility/detached-launch': resolve(__dirname, 'src/utility/detached-launch-entry.ts'),
          },
          output: { format: 'es', entryFileNames: '[name].js' },
        },
      },
      resolve: {
        alias: {
          '@/shared': resolve(__dirname, 'src/shared'),
        },
      },
    },
    preload: {
      define: {
        __OK_DESKTOP_VARIANT__: JSON.stringify(variant),
      },
      build: {
        sourcemap: 'hidden',
        rolldownOptions: {
          input: { index: resolve(__dirname, 'src/preload/index.ts') },
          output: { format: 'cjs', entryFileNames: '[name].js' },
        },
      },
    },
    ...(command === 'serve' ? { renderer: developmentRenderer } : {}),
  };
});

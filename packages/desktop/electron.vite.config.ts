import { resolve } from 'node:path';
import { defineConfig, type RendererViteConfig } from 'electron-vite';
import type { ConfigEnv } from 'vite';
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
import { type DesktopVariantName, parseDesktopVariantName } from './src/shared/desktop-variant';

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
function desktopVariantFor(command: ConfigEnv['command']): DesktopVariantName {
  const named = process.env.OK_DESKTOP_VARIANT;
  return parseDesktopVariantName(command === 'serve' && !named?.trim() ? 'cloud' : named);
}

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

export default defineConfig(({ command }) => ({
  main: {
    define: {
      __OK_DESKTOP_VARIANT__: JSON.stringify(desktopVariantFor(command)),
      __OK_CLOUD_ORIGIN__: JSON.stringify(process.env.OK_CLOUD_ORIGIN?.trim() ?? ''),
      __OK_BUILD_SHA__: JSON.stringify(process.env.GITHUB_SHA?.trim() ?? ''),
      __OK_SIMULATE_OFFLINE__: JSON.stringify(
        process.env.OK_DESKTOP_SIMULATE_OFFLINE === '1' ? '1' : '',
      ),
    },
    build: {
      externalizeDeps: true,
      sourcemap: 'hidden',
      rolldownOptions: {
        // node-pty lives in optionalDependencies (a failed native build must
        // not fail `bun install` on toolchain-less machines), but electron-vite's
        // `externalizeDeps: true` externalizes `dependencies` ONLY. Without this
        // explicit external, rolldown bundles node-pty's JS into out/main/chunks/
        // and its __dirname-relative native loader can no longer reach
        // app.asar.unpacked/node_modules/node-pty/ — every packaged terminal
        // spawn then fails ("The terminal stopped unexpectedly.", the v0.25.0
        // stable regression). Pinned by electron-builder-node-pty-deps.test.ts.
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
      __OK_DESKTOP_VARIANT__: JSON.stringify(desktopVariantFor(command)),
    },
    build: {
      sourcemap: 'hidden',
      rolldownOptions: {
        // ONE preload entry, deliberately. A sandboxed preload's `require` is
        // a polyfill over an allowlist of module NAMES (`electron`, a few node
        // builtins) and cannot resolve a relative path, so every preload must
        // be a single self-contained file. Rolldown splits any module two
        // entries share into `chunks/` and offers no per-entry inlining knob
        // (`codeSplitting: false` is rejected outright for multi-input builds),
        // so a second entry here silently kills BOTH preloads: `window.okDesktop`
        // goes undefined and the editor falls into web mode. The uninstall
        // window's narrow bridge therefore ships inside this entry and is
        // selected at exposure time — see `src/preload/uninstall.ts`.
        input: { index: resolve(__dirname, 'src/preload/index.ts') },
        // CommonJS, not ESM. Electron's sandboxed preload (webPreferences.sandbox: true,
        // our locked default) only supports CommonJS — ESM preloads require
        // sandbox: false and are an Electron 28+ feature with different ABI. Emitting
        // `cjs` produces `out/preload/index.js` (matches `preload:` path in main/index.ts)
        // and works under our sandbox. Without this, Electron silently fails to load
        // the preload script and `window.okDesktop` is never populated — renderer
        // falls into the web-mode branch and the Navigator never appears.
        // `entryFileNames: '[name].js'` overrides electron-vite's default `.cjs`/`.mjs`
        // suffixing so main's `join(__dirname, '../preload/index.js')` load path works
        // without having to special-case the extension.
        output: { format: 'cjs', entryFileNames: '[name].js' },
      },
    },
  },
  ...(command === 'serve' ? { renderer: developmentRenderer } : {}),
}));

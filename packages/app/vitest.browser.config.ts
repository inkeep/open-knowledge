import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import type { Plugin } from 'vite';
import svgr from 'vite-plugin-svgr';
import { configDefaults, defineConfig, type ViteUserConfig } from 'vitest/config';
import { durationSequence } from '../../test-support/duration-sequencer.ts';
import { okVitestBase } from '../../test-support/vitest.base.ts';
import { mermaidLayoutPlugin } from './src/build/mermaid-layout-plugin.ts';
import { agentThreadHosts } from './tests/foundation/agent-thread-hosts.test-helper.ts';
import {
  BROWSER_OPTIMIZE_DEPS_INCLUDE,
  dependencyReloadGuard,
} from './tests/foundation/browser-dependency-optimizer.ts';
import { runBrowserFixture } from './tests/foundation/browser-fixture-command.ts';
import { lazyLoadTargets } from './tests/foundation/browser-lazy-warmup.ts';
import { withMockContracts } from './tests/foundation/browser-mock-provider.ts';
import {
  installNetworkGuard,
  takeBlockedNetworkRequests,
} from './tests/foundation/browser-network-guard.ts';
import {
  BROWSER_PRODUCT_MODULE_EXCLUDES,
  browserCiValue,
  browserNodeSubstitutes,
} from './tests/foundation/browser-node-compat.ts';
import { servePathBytes, stopServingPathBytes } from './tests/foundation/browser-path-bytes.ts';
import {
  readSystemClipboard,
  writeSystemClipboard,
} from './tests/foundation/browser-system-clipboard.ts';
import { buildAppStylesheet } from './tests/foundation/build-app-stylesheet.ts';
import { chatAttachmentStore } from './tests/foundation/chat-attachment-store.test-helper.ts';
import {
  chromiumGcLaunchEnvGuard,
  readChromiumGcLaunchEnv,
} from './tests/foundation/chromium-gc-launch-env.ts';
import { nativeMenuTemplate } from './tests/foundation/native-menu-template.test-helper.ts';
import { sentryPageLoad } from './tests/foundation/sentry-page-load-command.ts';
import { RENDERER_DEDUPE } from './vite.dedupe.ts';
import { devDomFreeParserAliasPlugin } from './vite.parser.ts';
import { RENDERER_REACT_OPTIONS, rendererTransforms } from './vite.renderer-transforms.ts';
import { rendererShikiShimAliases } from './vite.shiki-shims.ts';
import { APP_SVGR_OPTIONS } from './vite.svgr.ts';

const srcDir = fileURLToPath(new URL('./src/', import.meta.url));
const appRoot = fileURLToPath(new URL('./', import.meta.url));

const BROWSER_FILE_BRIDGE_ROOTS = [
  srcDir,
  fileURLToPath(new URL('./tests/', import.meta.url)),
  fileURLToPath(new URL('../../test-support/', import.meta.url)),
];

export const APP_BROWSER_SETUP_FILES = [
  fileURLToPath(new URL('./tests/foundation/browser-setup.ts', import.meta.url)),
  fileURLToPath(new URL('./tests/foundation/keyed-file-change-retries.setup.ts', import.meta.url)),
];

const BROWSER_TEST_FILES = '**/*.browser.test.ts?(x)';
const ISOLATED_BROWSER_INSTANCES = [
  { name: 'chromium-clipboard-notice-copy', file: 'src/components/notice-copy.browser.test.tsx' },
  {
    name: 'chromium-clipboard-toast-gestures',
    file: 'src/components/ConnectingBanner.lifecycle.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-toast-stack',
    file: 'src/components/ui/base-toast.stack.browser.test.tsx',
  },
  { name: 'chromium-touch-emulation', file: 'src/comments/CommentMarginRail.browser.test.tsx' },
  {
    name: 'chromium-touch-emulation-comment-card',
    file: 'src/comments/V1ThreadCard.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-brain-row-menu',
    file: 'src/cloud-web/ShellBrainList.find-row-menu.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-files',
    file: 'src/components/FileTree.row-descriptions.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-upload-actions',
    file: 'src/editor/components/asset-upload-actions.editor.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-graph-drag',
    file: 'src/components/force-graph-touch-drag.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-tooltip',
    file: 'src/components/ui/base-tooltip.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-property-row',
    file: 'src/components/property-row-touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-skills-menu',
    file: 'src/components/SkillsTree.touch-menu.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-bell-badge',
    file: 'src/cloud-web/ShellWorkspaceBell.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-workspace-switcher',
    file: 'src/cloud-web/WorkspaceSwitcher.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-app-header-window',
    file: 'src/components/AppHeader.touch-window.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-app-header-menu-fill',
    file: 'src/components/AppHeader.touch-menu-fill.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-editor-header',
    file: 'src/components/EditorHeader.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-editor-tabs',
    file: 'src/components/EditorTabs.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-editor-find',
    file: 'src/components/EditorArea.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-composer-settings',
    file: 'src/components/ComposerSettingsTrigger.touch.browser.test.tsx',
  },
  {
    name: 'chromium-touch-emulation-trailing-affordance',
    file: 'src/editor/extensions/trailing-affordance.browser.test.ts',
  },
];
const INPUT_PROFILE_BROWSER_FILE =
  'src/components/acp/ThreadView.message-actions-input.browser.test.tsx';
const INPUT_PROFILE_BROWSER_INSTANCES = [
  {
    name: 'chromium-input-touchscreen-laptop',
    blinkSettings:
      'primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=2',
  },
  {
    name: 'chromium-input-phone',
    blinkSettings:
      'primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1',
  },
  {
    name: 'chromium-input-mouse-only',
    blinkSettings:
      'primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
  },
  {
    name: 'chromium-input-no-pointer',
    blinkSettings:
      'primaryPointerType=1,availablePointerTypes=1,primaryHoverType=1,availableHoverTypes=1',
  },
];
const PARK_POINTER_SETUP_FILE = fileURLToPath(
  new URL('./tests/foundation/park-pointer.setup.ts', import.meta.url),
);
const BROWSER_TEST_EXCLUDES = [
  ...okVitestBase.test.exclude.filter((pattern) => pattern !== BROWSER_TEST_FILES),
  'public/excalidraw-assets/**',
  '.excalidraw-assets-staging-*',
];

function browserPlugins(...launchGuards: Plugin[]) {
  return [
    mermaidLayoutPlugin(),
    ...okVitestBase.plugins,
    ...launchGuards,
    dependencyReloadGuard(),
    devDomFreeParserAliasPlugin(),
    browserCiValue(process.env),
    browserNodeSubstitutes(BROWSER_FILE_BRIDGE_ROOTS),
    svgr(APP_SVGR_OPTIONS),
    ...rendererTransforms({
      ...RENDERER_REACT_OPTIONS,
      exclude: [...BROWSER_PRODUCT_MODULE_EXCLUDES],
    }),
  ];
}

const browserOptions = {
  tsconfig: okVitestBase.tsconfig,
  resolve: {
    conditions: ['module', 'browser', 'development'],
    alias: [{ find: /^@\//, replacement: srcDir }, ...rendererShikiShimAliases(appRoot)],
    dedupe: [...RENDERER_DEDUPE],
  },
  optimizeDeps: { force: true, include: [...BROWSER_OPTIMIZE_DEPS_INCLUDE] },
  test: {
    sequence: durationSequence(new URL('./', import.meta.url), {
      companionShare: 0.01,
      sortByDuration: false,
    }),
    testTimeout: okVitestBase.test.testTimeout,
    hookTimeout: okVitestBase.test.hookTimeout,
    fsModuleCache: okVitestBase.test.fsModuleCache,
    env: okVitestBase.test.env,
    clearMocks: okVitestBase.test.clearMocks,
    expect: okVitestBase.test.expect,
    tags: okVitestBase.test.tags,
    include: [BROWSER_TEST_FILES],
    exclude: BROWSER_TEST_EXCLUDES,
    setupFiles: APP_BROWSER_SETUP_FILES,
    globalSetup: [fileURLToPath(new URL('./scripts/compile-i18n-catalogs.ts', import.meta.url))],
    reporters: [...configDefaults.reporters, 'json'],
    outputFile: { json: 'test-results/vitest-browser.json' },
    isolate: true,
    browser: {
      enabled: true,
      importMapMocks: false,
      traceView: 'off',
      dependencySourcemaps: process.env.CI === 'true' ? false : undefined,
      provider: withMockContracts(playwright()),
      headless: true,
      screenshotFailures: false,
      instances: [
        {
          browser: 'chromium',
          setupFiles: [PARK_POINTER_SETUP_FILE],
          exclude: [
            ...BROWSER_TEST_EXCLUDES,
            ...ISOLATED_BROWSER_INSTANCES.map(({ file }) => file),
            INPUT_PROFILE_BROWSER_FILE,
          ],
        },
        ...ISOLATED_BROWSER_INSTANCES.map(({ name, file }) => ({
          browser: 'chromium' as const,
          name,
          include: [file],
        })),
        ...INPUT_PROFILE_BROWSER_INSTANCES.map(({ name, blinkSettings }) => ({
          browser: 'chromium' as const,
          name,
          include: [INPUT_PROFILE_BROWSER_FILE],
          setupFiles: [PARK_POINTER_SETUP_FILE],
          provider: withMockContracts(
            playwright({ launchOptions: { args: [`--blink-settings=${blinkSettings}`] } }),
          ),
        })),
      ],
      commands: {
        parkPointerOutsideViewport: ({ page }) => page.mouse.move(-1, -1),
        sentryPageLoad,
        runBrowserFixture,
        installNetworkGuard,
        takeBlockedNetworkRequests,
        servePathBytes,
        stopServingPathBytes,
        buildAppStylesheet,
        agentThreadHosts,
        chatAttachmentStore,
        readSystemClipboard,
        writeSystemClipboard,
        nativeMenuTemplate,
      },
    },
  },
} satisfies ViteUserConfig;

export const appBrowserVitestConfig = {
  ...browserOptions,
  get plugins() {
    return browserPlugins(chromiumGcLaunchEnvGuard());
  },
} satisfies ViteUserConfig;

export default defineConfig(() => {
  const launch = readChromiumGcLaunchEnv(process.env);
  if (!launch.ok) {
    return {
      ...browserOptions,
      plugins: [...okVitestBase.plugins, chromiumGcLaunchEnvGuard(launch)],
    };
  }
  return {
    ...browserOptions,
    plugins: browserPlugins(),
    server: { warmup: { clientFiles: lazyLoadTargets(srcDir) } },
  };
});

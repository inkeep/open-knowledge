import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import {
  type ConfigEnv,
  defineConfig,
  loadEnv,
  mergeConfig,
  type Plugin,
  type PluginOption,
  type UserConfig,
} from 'vite';
import svgr from 'vite-plugin-svgr';
import { z } from 'zod';
import { injectAppVersionEnv } from './src/build/app-version';
import { chromeTokensVitePlugin } from './src/build/chrome-tokens-vite-plugin';
import { e2eCoverageDir } from './src/build/e2e-coverage-contract';
import { e2eCoveragePlugin } from './src/build/e2e-coverage-plugin';
import { excalidrawSubsetWorkerPlugin } from './src/build/excalidraw-subset-worker-plugin';
import { mermaidLayoutPlugin } from './src/build/mermaid-layout-plugin.ts';
import { PREBUILT_OUT_DIR_ENV } from './src/build/prebuilt-dev-contract';
import { prepaintScriptPlugin } from './src/build/prepaint-script-plugin';
import { rejectionLoopGuardPlugin } from './src/build/rejection-loop-guard-plugin';
import { startupChunkSizePlugin } from './src/build/startup-chunk-size-plugin';
import { TEST_SERVER_STARTUP_ENV } from './src/build/test-server-startup-contract';
import {
  parseTestServerStartupRequest,
  testServerStartupPlugin,
} from './src/build/test-server-startup-plugin';
import { RENDERER_DEDUPE } from './vite.dedupe';
import { RENDERER_HTML_ENTRIES, rendererHtmlInput } from './vite.entries';
import { devDomFreeParserAliasPlugin, workerDomFreeParserPlugin } from './vite.parser';
import { rendererTransforms } from './vite.renderer-transforms';
import { routeTreeConfig } from './vite.routes';
import { rendererShikiShimAliases } from './vite.shiki-shims';
import { APP_SVGR_OPTIONS } from './vite.svgr';

injectAppVersionEnv();

const optionalSentryEnvironmentSchema = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional()
  .pipe(z.enum(['local', 'staging', 'production']).optional());

const shareFrom0To1 = z.number().min(0).max(1);

const optionalSentryTracesSampleRateSchema = z
  .string()
  .trim()
  .transform((value) => value || undefined)
  .optional()
  .refine(
    (rate) => rate === undefined || shareFrom0To1.safeParse(Number(rate)).success,
    'VITE_SENTRY_TRACES_SAMPLE_RATE must be a number from 0 to 1',
  );

const vitePort = process.env.VITE_PORT ? Number.parseInt(process.env.VITE_PORT, 10) : undefined;
const startupRequest = parseTestServerStartupRequest(process.env[TEST_SERVER_STARTUP_ENV]);
if (
  startupRequest !== undefined &&
  process.env.VITE_PORT !== String(startupRequest.candidatePort)
) {
  throw new Error('automatic Vite startup candidate differs from VITE_PORT');
}

// Per-worker Vite optimized-dependency cache dir. Set by the per-worker
// Playwright fixture alongside `VITE_PORT` and `OK_TEST_CONTENT_DIR`, so N
// concurrent dev servers do not share `<root>/node_modules/.vite` — the
// dependency optimizer is single-writer over its cacheDir, and re-optimization
// rewrites chunk hashes mid-flight for any peer worker's browser. Unset
// everywhere else (production `vite build`, plain `bun run dev`) → Vite default.
const viteCacheDir = process.env.OK_TEST_VITE_CACHE_DIR;

const baseConfig = (rendererPlugins: PluginOption[]): UserConfig => ({
  base: './',
  // `undefined` lets Vite resolve its own default
  // (`<root>/node_modules/.vite`) for non-test paths; the per-worker
  // Playwright fixture overrides via `OK_TEST_VITE_CACHE_DIR`.
  cacheDir: viteCacheDir,
  optimizeDeps: {
    // Scope the dependency scanner to the real app entries. Vite's default
    // entries glob (every `**/*.html`) also picks up
    // `scripts/audit-strings/viewer-template.html`, which wastes scan work
    // and appeared as a scan entry in the CI dep-scan failures ("Failed to
    // run dependency scan … The server is being restarted or closed").
    entries: Object.values(RENDERER_HTML_ENTRIES),
  },
  // Default Vite envPrefix is `VITE_` only — keep it that way. The cold-mount
  // PROD-build override lives at `VITE_OK_PERF_INSTRUMENT` (alongside the
  // other `VITE_OK_PERF_*` rollout flags) so no custom prefix entry is
  // needed; that mechanically prevents the startsWith() namespace leak that
  // an `OK_PERF_INSTRUMENT` prefix would have. New client-exposed perf
  // controls follow the same `VITE_OK_PERF_*` convention.
  plugins: [
    mermaidLayoutPlugin(),
    // `rejectionLoopGuardPlugin` self-gates to `apply: 'serve'` and injects
    // an inline script at `head-prepend` so its `unhandledrejection`
    // listener registers before `@vite/client`. See the plugin's docblock
    // for the loop it breaks.
    rejectionLoopGuardPlugin(),
    devDomFreeParserAliasPlugin(),
    chromeTokensVitePlugin(),
    ...prepaintScriptPlugin(),
    svgr(APP_SVGR_OPTIONS),
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
      ...routeTreeConfig(import.meta.dirname),
    }),
    ...rendererPlugins,
    startupChunkSizePlugin({ limitKb: 1500 }),
    excalidrawSubsetWorkerPlugin(),
    ...(startupRequest === undefined
      ? []
      : [
          testServerStartupPlugin(startupRequest),
          import(new URL('./src/build/test-loop-marker-plugin.ts', import.meta.url).href).then(
            ({ testLoopMarkerPlugin }: typeof import('./src/build/test-loop-marker-plugin')) =>
              testLoopMarkerPlugin(),
          ),
          ...(e2eCoverageDir(process.env) === undefined
            ? []
            : [e2eCoveragePlugin(join(import.meta.dirname, '../..'))]),
        ]),
  ],
  worker: {
    plugins: () => [workerDomFreeParserPlugin()],
  },
  resolve: {
    tsconfigPaths: true,
    alias: rendererShikiShimAliases(import.meta.dirname),
    // Single source of truth — see `./vite.dedupe.ts` for the full
    // rationale (prosemirror dual-instance, React hook identity, yjs
    // import-guard + dual prosemirror-binding-stack identity-mismatch).
    // The same array drives `packages/desktop/electron.vite.config.ts`'s
    // renderer block, so a new entry added here propagates without
    // manual mirror.
    dedupe: [...RENDERER_DEDUPE],
  },
  server: {
    port: vitePort ?? 5173,
    strictPort: startupRequest === undefined && vitePort !== undefined,
    watch: {
      // Exclude the content/ directory from Vite's HMR watcher.
      // Markdown files here are managed by the Hocuspocus file watcher + persistence
      // layer. Letting Vite HMR also watch them causes a full page reload on every
      // persistence write, which drops in-flight typing and jumps the cursor.
      // Playwright artifacts get the same treatment: a test run writing
      // playwright-report/index.html force-reloads every connected dev window
      // (including a live OK Desktop renderer), which can land blank.
      ignored: [
        '**/content/**',
        '**/playwright-report/**',
        '**/playwright-report-json/**',
        '**/test-results/**',
      ],
    },
  },
  json: { namedExports: false },
  build: {
    chunkSizeWarningLimit: 2500,
    manifest: true,
    rolldownOptions: {
      input: rendererHtmlInput(import.meta.dirname),
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/]react[\\/]/, priority: 1 },
            { name: 'pierre-trees', test: /[\\/]node_modules[\\/]@pierre[\\/]trees[\\/]/ },
            // STOP: zod-jitless.ts must share zod's chunk, so it runs before any other chunk builds a schema.
            {
              name: 'zod',
              test: /[\\/]node_modules[\\/]zod[\\/]|[\\/]src[\\/]lib[\\/]zod-jitless\.ts$/,
              priority: 1,
            },
            // WARN: the runtime chunks @excalidraw/excalidraw's dist/{prod,dev}/subset-worker.chunk.js import besides its subset chunk; keep in step with them on upgrade.
            {
              name: 'excalidraw-worker-runtime',
              test: /[\\/]@excalidraw[\\/]excalidraw[\\/]dist[\\/](?:prod[\\/]chunk-(?:A66AFZZU|SRAX5OIU)|dev[\\/]chunk-(?:XDFCUUT6|Y3BTNZQY))\.js$/,
            },
          ],
        },
      },
      // Filter known false-positive warnings. Re-evaluate when bumping
      // rolldown / vite. Anything not matched falls through to default.
      onLog(level, log, defaultHandler) {
        // `@protobufjs/inquire` uses `eval("quire".replace(/^/,"re"))(name)`
        // as a deliberate require-detection workaround for bundlers. Reaches
        // us transitively via @opentelemetry/otlp-transformer (every OTLP
        // exporter). Cannot be patched at source.
        if (
          log.code === 'EVAL' &&
          typeof log.id === 'string' &&
          log.id.includes('/@protobufjs/inquire/')
        ) {
          return;
        }
        if (log.code === 'PLUGIN_TIMINGS') {
          return;
        }
        defaultHandler(level, log);
      },
    },
  },
});

function stageBrowserSourceMaps(directory: string): Plugin {
  return {
    name: 'ok:stage-sentry-browser-maps',
    writeBundle({ dir }, bundle) {
      if (!dir) return;
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.code.includes('//# debugId=')) continue;
        const source = join(dir, chunk.fileName);
        const target = join(directory, chunk.fileName);
        try {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(`${source}.map`, `${target}.map`);
          copyFileSync(source, target);
        } catch (error) {
          const failure: NodeJS.ErrnoException | undefined =
            error instanceof Error ? error : undefined;
          const missingMap = failure?.code === 'ENOENT' && failure.path === `${source}.map`;
          const action = missingMap ? 'Skipping missing' : 'Failed to stage';
          const cause = failure?.code ? `${failure.syscall} ${failure.code}` : 'unknown I/O error';
          console.log(`::warning::${action} Sentry source map for ${chunk.fileName} (${cause}).`);
        }
      }
    },
  };
}

export function browserSentryConfig({ mode, command }: ConfigEnv): UserConfig {
  const environment = loadEnv(mode, import.meta.dirname, '');
  const dsn = environment.VITE_SENTRY_DSN?.trim();
  if (!dsn) return {};
  const mapsDirectory = command === 'build' && process.env.OK_SENTRY_BROWSER_MAPS_DIR;
  const authToken = environment.SENTRY_AUTH_TOKEN?.trim();
  const org = environment.SENTRY_ORG?.trim();
  const release = environment.VITE_SENTRY_RELEASE;
  optionalSentryTracesSampleRateSchema.parse(environment.VITE_SENTRY_TRACES_SAMPLE_RATE);
  const sentryEnvironment = optionalSentryEnvironmentSchema.parse(
    environment.SENTRY_ENVIRONMENT ?? (command === 'serve' ? 'local' : undefined),
  );
  const plugins: PluginOption[] = [];
  if (mapsDirectory) {
    plugins.push(
      sentryVitePlugin({
        telemetry: false,
        silent: true,
        release: { name: release, create: false, finalize: false, setCommits: false },
        sourcemaps: { disable: 'disable-upload' },
      }),
      stageBrowserSourceMaps(mapsDirectory),
    );
  } else if (authToken && org) {
    plugins.push(
      sentryVitePlugin({
        org,
        project: new URL(dsn).pathname.split('/').at(-1),
        authToken,
        release: { name: release },
        sourcemaps: {
          filesToDeleteAfterUpload: [
            join(import.meta.dirname, 'dist/**/*.map'),
            join(import.meta.dirname, 'dist-dev/**/*.map'),
            ...(environment[PREBUILT_OUT_DIR_ENV]
              ? [join(environment[PREBUILT_OUT_DIR_ENV], '**/*.map')]
              : []),
          ],
        },
      }),
    );
  }
  return {
    plugins,
    define: {
      ...(release && { 'import.meta.env.VITE_SENTRY_RELEASE': JSON.stringify(release) }),
      ...(sentryEnvironment && {
        'import.meta.env.VITE_SENTRY_ENVIRONMENT': JSON.stringify(sentryEnvironment),
      }),
    },
    build: { sourcemap: plugins.length ? 'hidden' : false },
  };
}

export function createAppViteConfig(env: ConfigEnv, rendererPlugins: PluginOption[]) {
  return mergeConfig(baseConfig(rendererPlugins), browserSentryConfig(env));
}

export default defineConfig((env) =>
  createAppViteConfig(env, [
    ...rendererTransforms(),
    import(new URL('./src/server/hocuspocus-plugin.ts', import.meta.url).href).then(
      ({ hocuspocusPlugin }: typeof import('./src/server/hocuspocus-plugin')) => hocuspocusPlugin(),
    ),
  ]),
);

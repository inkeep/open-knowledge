import { readdirSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { configDefaults, type ViteUserConfig } from 'vitest/config';
import { testsTheReadCheckMayCheck } from './read-declarations-lookup.ts';
import { UNCACHED_TEST_GLOBS } from './uncached-tier.ts';
import { vitestRunEvidence } from './vitest-run-evidence.ts';

const cpuCount = availableParallelism();
const boundedMaxForks =
  !process.env.CI && cpuCount >= 8 ? Math.max(1, Math.floor(cpuCount / 4)) : undefined;

const IMPORT_META_DIR = /import\.meta\.dir(?![\w$])/g;

export const importMetaDirPlugin: Plugin = {
  name: 'ok-bun-import-meta-dir',
  enforce: 'pre',
  transform(code: string) {
    if (!code.includes('import.meta')) return null;
    IMPORT_META_DIR.lastIndex = 0;
    const out = code.replace(IMPORT_META_DIR, 'import.meta.dirname');
    return out === code ? null : { code: out, map: null };
  },
};

const bunGlobalShimPath = fileURLToPath(new URL('./bun-global-shim.ts', import.meta.url));

const noNetConnectPath = fileURLToPath(new URL('./no-net-connect.ts', import.meta.url));

const readDeclarationsPath = fileURLToPath(new URL('./read-declarations.ts', import.meta.url));
const testHomeGlobalSetup = fileURLToPath(new URL('./test-home.ts', import.meta.url));
const testHomeSetup = fileURLToPath(new URL('./test-home.setup.ts', import.meta.url));

export const okVitestBase = {
  // WARN: Vite compiles every module a test loads with this root tsconfig.json, so emit options in a package's own tsconfig.json (jsx, decorators, class fields) do not reach those modules; code a test bundles with esbuild still reads the nearest tsconfig.json, and a package that needs its own emit options in Vite names its own tsconfig in its Vitest config.
  tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
  plugins: [importMetaDirPlugin, vitestRunEvidence()],
  resolve: {
    conditions: ['development'],
  },
  ssr: {
    resolve: {
      conditions: ['development'],
      externalConditions: ['development'],
    },
  },
  test: {
    environment: 'node',
    fsModuleCache: true,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: { DO_NOT_TRACK: '1' },
    // UPSTREAM(nodejs/node#66366, nodejs/node#66376): Node 24's V8 can free a WebAssembly import wrapper twice when a worker thread tiers it up while wasm code GC frees it, aborting the fork; remove once the Node pin carries that backport or moves to 26.
    execArgv: ['--no-wasm-code-gc'],
    clearMocks: false,
    expect: { requireAssertions: true },
    tags: [
      {
        name: 'known-bug',
        description:
          'Asserts the correct behaviour of a tracked bug through expectKnownBug; listed by pnpm known-reds.',
      },
      {
        name: 'quarantine',
        description:
          'A flaky test declared skipped with an issue, an owner and an expiry; listed by pnpm known-reds.',
      },
    ],
    globalSetup: [testHomeGlobalSetup],
    setupFiles: [testHomeSetup, bunGlobalShimPath, noNetConnectPath, readDeclarationsPath],
    include: ['**/*.test.ts?(x)'],
    exclude: [
      ...configDefaults.exclude,
      '**/*.spec.*',
      '**/*.e2e.*',
      '**/*.dom.test.ts?(x)',
      '**/*.browser.test.ts?(x)',
      '**/*.node.test.ts?(x)',
      ...UNCACHED_TEST_GLOBS,
      '**/dist/**',
      '**/.next/**',
    ],
    ...(boundedMaxForks === undefined ? {} : { minWorkers: 1, maxWorkers: boundedMaxForks }),
  },
} satisfies ViteUserConfig;

export type SharedWorkerPool = 'forks' | 'threads';

const NEEDS_OWN_WORKER =
  /\bvi\.(?:mock|doMock|unmock|doUnmock)\(|@vitest-environment\s|from '(?:jsdom|happy-dom|node:inspector(?:\/promises)?)'/;
const TEST_FILE = /\.test\.(?:tsx?|mjs)$/;
const SOURCE_FILE = /\.(?:tsx?|mjs)$/;
const SPECIFIER_ENDINGS = ["'", ".ts'", ".mjs'"];
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist']);

function sourceFiles(root: string): string[] {
  const found: string[] = [];
  const visit = (relativeDir: string) => {
    for (const entry of readdirSync(join(root, relativeDir), { withFileTypes: true })) {
      const relativePath = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !SKIPPED_DIRECTORIES.has(entry.name))
          visit(relativePath);
      } else if (entry.isFile() && SOURCE_FILE.test(entry.name)) {
        found.push(relativePath);
      }
    }
  };
  visit('');
  return found;
}

export function filesNeedingOwnWorker(root: string, files: readonly string[]): string[] {
  const contents = new Map<string, string>();
  for (const file of files) {
    const text = readFileSync(join(root, file), 'utf8');
    if (TEST_FILE.test(file) || NEEDS_OWN_WORKER.test(text)) contents.set(file, text);
  }
  const helperSpecifiers = [...contents]
    .filter(([file, text]) => !TEST_FILE.test(file) && NEEDS_OWN_WORKER.test(text))
    .map(([file]) => `/${basename(file).replace(SOURCE_FILE, '')}`);
  return [...contents]
    .filter(
      ([file, text]) =>
        TEST_FILE.test(file) &&
        (NEEDS_OWN_WORKER.test(text) ||
          helperSpecifiers.some((specifier) =>
            SPECIFIER_ENDINGS.some((ending) => text.includes(`${specifier}${ending}`)),
          )),
    )
    .map(([file]) => file)
    .sort();
}

export function withSharedWorkers<
  Config extends { test: { exclude: string[]; setupFiles?: readonly string[] } },
>(
  config: Config,
  options: {
    root: URL;
    pool: SharedWorkerPool;
    isolated: readonly string[];
    integration?: readonly string[];
  },
) {
  const root = fileURLToPath(options.root);
  const integrationFiles = [...new Set(options.integration ?? [])].sort();
  const listed = [
    ...options.isolated.map((file) => ({ file, list: 'isolated' })),
    ...integrationFiles.map((file) => ({ file, list: 'integration' })),
  ];
  const missing = listed.filter(
    ({ file }) => !statSync(join(root, file), { throwIfNoEntry: false })?.isFile(),
  );
  if (missing.length > 0) {
    throw new Error(
      `withSharedWorkers: ${missing.map(({ file, list }) => `the ${list} list names ${file}`).join(', ')}, which is not a file under ${root}. A renamed or moved test would otherwise run in the shared pool; update the list.`,
    );
  }
  const files = sourceFiles(root);
  const readChecked = testsTheReadCheckMayCheck(
    root,
    files,
    files.filter((file) => TEST_FILE.test(file)),
    integrationFiles,
  );
  const ownWorker = new Set([
    ...options.isolated,
    ...filesNeedingOwnWorker(root, files),
    ...readChecked.named,
  ]);
  const integrationSet = new Set(integrationFiles);
  const isolatedFiles = [...ownWorker].filter((file) => !integrationSet.has(file)).sort();
  const project = <Test extends object>(name: string, test: Test) => ({
    ...config,
    extends: false,
    test: { ...config.test, name, ...test },
  });
  // UPSTREAM(vitest-dev/vitest#12055, vitest-dev/vitest#11779): Remove when the adopted runner delivers daemon timeouts, delivers and cancels avatar frames through stale references, uninstalls a file's fake clock before the next file in a reused fork, and restores the bindings a file replaced directly or through vi.stubGlobal, without this setup.
  const sharedSetupFiles = [
    fileURLToPath(new URL('./shared-worker-timer-entry.setup.ts', import.meta.url)),
    ...(config.test.setupFiles ?? []),
    fileURLToPath(new URL('./shared-worker-timer-baseline.setup.ts', import.meta.url)),
  ];
  const shared = project('shared', {
    setupFiles: sharedSetupFiles,
    pool: options.pool,
    isolate: false,
    exclude: [
      ...config.test.exclude,
      ...isolatedFiles,
      ...integrationFiles,
      ...readChecked.scopeGlobs,
    ],
  });
  const scopeIsolated =
    readChecked.scopeGlobs.length > 0 && integrationFiles.length > 0
      ? { exclude: [...config.test.exclude, ...integrationFiles] }
      : {};
  const lists = [
    {
      name: 'isolated',
      pool: 'forks' as const,
      isolate: true,
      include: [...isolatedFiles, ...readChecked.scopeGlobs],
      ...scopeIsolated,
    },
    {
      name: 'integration',
      setupFiles: sharedSetupFiles,
      pool: options.pool,
      isolate: false,
      include: integrationFiles.filter((file) => !ownWorker.has(file)),
    },
    {
      name: 'integration-isolated',
      pool: 'forks' as const,
      isolate: true,
      include: integrationFiles.filter((file) => ownWorker.has(file)),
    },
  ];
  return {
    ...config,
    test: {
      ...config.test,
      projects: [
        shared,
        ...lists
          .filter(({ include }) => include.length > 0)
          .map(({ name, ...test }) => project(name, test)),
      ],
    },
  };
}

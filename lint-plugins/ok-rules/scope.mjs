import { realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { TEST_ONLY_SOURCE_SUFFIXES } from '../../test-support/test-only-source-file.mjs';
import { globToRegExp, normalizeRelativePath } from '../no-comments/scope.mjs';
import { STARTUP_READER_IMPORTERS } from './personal-settings-reader-forms.mjs';
import { RUNTIME_PROFILE_CAPABILITY_ALLOWLIST } from './runtime-profile-capability-allowlist.mjs';

const CACHE = new Map();

function matches(glob, path) {
  let re = CACHE.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    CACHE.set(glob, re);
  }
  return re.test(path);
}

export const UNSCOPED_RULES = new Set([
  'microcopy-ellipsis',
  'no-bare-text-beside-conditional',
  'no-empty-jsx-expression',
  'no-hand-rolled-spinner',
  'no-redundant-jsx-element-braces',
  'no-sentinel-signal-target',
  'no-split-suggestion-dispatch',
]);

export const CLOUD_WEB_UI_FOLDERS = [
  'packages/app/src/cloud-web',
  'packages/app/src/routes',
  'packages/app/src/settings',
];

const SOURCE_EXTENSIONS = ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'];

export const BROWSER_STORAGE_RULE_ROOTS = ['packages/app/src'];

export const WORKSPACE_ROLE_RULE_ROOTS = [
  'packages/app/src',
  'packages/desktop/src',
  'packages/plugin/src',
];

export const WORKSPACE_ROLE_READING_MODULES = [
  'packages/app/src/settings/sections/AccountWorkspacesSection.tsx',
];

const UI_SOURCE_EXCLUSIONS = [
  '!**/*.test.tsx',
  '!**/*.dom.test.tsx',
  '!**/*.test-helper.tsx',
  '!**/*.stories.tsx',
];

const CLOUD_WEB_UI_SOURCES = [
  ...CLOUD_WEB_UI_FOLDERS.map((folder) => `${folder}/**/*.tsx`),
  ...UI_SOURCE_EXCLUSIONS,
];

const API_CONTRACT_MODULES = [
  'packages/core/src/public-api/**',
  'packages/core/src/local-api/**',
  '**/control-plane/internal-api-contract.ts',
];

const API_CODE_SOURCES = [
  'packages/**/*.ts',
  'packages/**/*.tsx',
  'packages/**/*.mts',
  'packages/**/*.cts',
  'packages/**/*.mjs',
  ...API_CONTRACT_MODULES.map((path) => `!${path}`),
  '!packages/*/scripts/**',
  ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `!**/*${suffix}`),
  '!**/*.test.mts',
  '!**/*.test.cts',
  '!**/*.test.mjs',
  '!**/*.test-helper.mts',
  '!**/*.test-helper.cts',
  '!**/*.test-helper.mjs',
  '!**/tests/**',
  '!**/test-support/**',
];

export const PUBLIC_API_HANDLER_MODULES = [
  'packages/*/control-plane/**/*-api.ts',
  '!packages/*/control-plane/**/*-internal-api.ts',
];

export const RULE_SCOPES = {
  'no-handler-permission-refusal': [
    ...PUBLIC_API_HANDLER_MODULES,
    'lint-plugins/ok-rules/__fixtures__/no-handler-permission-refusal.fixture.tsx',
  ],
  'settings-nav-button': [
    'packages/app/src/settings/**/*.tsx',
    'packages/app/src/cloud-web/Settings*.tsx',
    'packages/app/src/cloud-web/Billing*.tsx',
    ...UI_SOURCE_EXCLUSIONS,
    'lint-plugins/ok-rules/__fixtures__/settings-nav-button.fixture.tsx',
  ],
  'no-inline-settings-text-input': [
    ...CLOUD_WEB_UI_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/no-inline-settings-text-input.fixture.tsx',
  ],
  'destructive-action-variant': [
    ...CLOUD_WEB_UI_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/destructive-action-variant.fixture.tsx',
  ],
  'no-nested-card': [
    ...CLOUD_WEB_UI_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/no-nested-card.fixture.tsx',
  ],
  'no-adjacent-primary-buttons': [
    ...CLOUD_WEB_UI_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/no-adjacent-primary-buttons.fixture.tsx',
  ],
  'microcopy-length': [
    ...CLOUD_WEB_UI_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/microcopy-length.fixture.tsx',
  ],
  'primary-sibling-variant': [
    'packages/app/src/**/*.tsx',
    ...UI_SOURCE_EXCLUSIONS,
    'lint-plugins/ok-rules/__fixtures__/primary-sibling-variant.fixture.tsx',
  ],
  'require-lazy-with-preload': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/app/src/**/*.mts',
    'packages/app/src/**/*.cts',
    'packages/app/src/**/*.js',
    'packages/app/src/**/*.jsx',
    'packages/app/src/**/*.mjs',
    'packages/app/src/**/*.cjs',
    '!packages/app/src/lib/lazy-with-preload.ts',
    'lint-plugins/ok-rules/__fixtures__/require-lazy-with-preload.fixture.tsx',
  ],
  'require-reduced-motion-guard': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `!**/*${suffix}`),
    '!**/*.stories.tsx',
    'lint-plugins/ok-rules/__fixtures__/require-reduced-motion-guard.fixture.tsx',
  ],
  'no-app-core-barrel-import': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/app/src/**/*.mts',
    'packages/app/src/**/*.cts',
    'packages/app/src/**/*.js',
    'packages/app/src/**/*.jsx',
    'packages/app/src/**/*.mjs',
    'packages/app/src/**/*.cjs',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.type-tests.ts',
    '!**/*.type-tests.tsx',
    '!**/*.e2e.ts',
    'lint-plugins/ok-rules/__fixtures__/no-app-core-barrel-import.fixture.tsx',
  ],
  'no-hand-rolled-test-file-suffix': [
    '**/*.ts',
    '**/*.tsx',
    '**/*.mts',
    '**/*.cts',
    '**/*.js',
    '**/*.jsx',
    '**/*.mjs',
    '**/*.cjs',
    '!test-support/test-only-source-file.mjs',
    'lint-plugins/ok-rules/__fixtures__/no-hand-rolled-test-file-suffix.fixture.tsx',
  ],
  'no-raw-route-hash-access': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    '!packages/app/src/lib/app-route.ts',
    '!packages/app/src/editor/components/Tabs.tsx',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-access.fixture.tsx',
  ],
  'no-raw-time-parse': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    '!packages/app/src/lib/time.ts',
    '!packages/app/src/lib/time-display.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/tests/**',
    'lint-plugins/ok-rules/__fixtures__/no-raw-time-parse.fixture.tsx',
  ],
  'no-raw-route-hash-construction': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    '!packages/app/src/lib/doc-hash.ts',
    '!packages/app/src/lib/app-route.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-raw-route-hash-construction.fixture.tsx',
  ],
  'path-conditional-map-driven-origin': [
    'packages/server/src/server-observers.ts',
    'lint-plugins/ok-rules/__fixtures__/path-conditional-map-driven-origin.fixture.tsx',
  ],
  'no-blocking-error-box': [
    'packages/desktop/src/**/*.ts',
    '!**/*.test.ts',
    '!**/*.test-helper.ts',
    'lint-plugins/ok-rules/__fixtures__/no-blocking-error-box.fixture.tsx',
  ],
  'require-windowshide-on-spawn': [
    'packages/server/src/**/*.ts',
    'packages/cli/src/**/*.ts',
    'packages/desktop/src/**/*.ts',
    '!**/*.test.ts',
    '!**/*.test-helper.ts',
    'lint-plugins/ok-rules/__fixtures__/require-windowshide-on-spawn.fixture.tsx',
  ],
  'require-utf8-multipart-parser': [
    '**/*.ts',
    '**/*.tsx',
    '**/*.mts',
    '!**/node_modules/**',
    '!**/dist/**',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test-helper.ts',
    '!packages/server/src/multipart.ts',
    'lint-plugins/ok-rules/__fixtures__/require-utf8-multipart-parser.fixture.tsx',
  ],
  'no-config-dir-literal': [
    'packages/*/src/**/*.ts',
    'packages/*/src/**/*.tsx',
    'packages/*/src/**/*.mts',
    '!packages/core/src/constants/openknowledge-dir.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.e2e.ts',
    '!**/*.type-tests.ts',
    '!packages/**/fixtures/**',
    'lint-plugins/ok-rules/__fixtures__/no-config-dir-literal.fixture.tsx',
  ],
  'no-personal-settings-store-import': [
    'packages/*/src/**/*.ts',
    'packages/*/src/**/*.tsx',
    'packages/*/src/**/*.mts',
    'packages/*/src/**/*.cts',
    'packages/*/src/**/*.js',
    'packages/*/src/**/*.jsx',
    'packages/*/src/**/*.mjs',
    'packages/*/src/**/*.cjs',
    '!packages/cli/src/background-host/**',
    '!packages/core/src/background-host/personal-settings.ts',
    '!packages/core/src/background-host/index.ts',
    '!packages/core/src/server.ts',
    '!packages/server/src/saved-themes-write.ts',
    '!packages/server/src/saved-themes-answers.ts',
    '!packages/server/src/index.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test.cts',
    '!**/*.test.js',
    '!**/*.test.jsx',
    '!**/*.test.mjs',
    '!**/*.test.cjs',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.test-helper.mts',
    '!**/*.test-helper.cts',
    '!**/*.test-helper.js',
    '!**/*.test-helper.jsx',
    '!**/*.test-helper.mjs',
    '!**/*.test-helper.cjs',
    '!**/*.type-tests.ts',
    '!**/*.type-tests.tsx',
    '!**/*.e2e.ts',
    'lint-plugins/ok-rules/__fixtures__/no-personal-settings-store-import.fixture.tsx',
  ],
  'no-personal-settings-startup-reader-import': [
    'packages/*/src/**/*.ts',
    'packages/*/src/**/*.tsx',
    'packages/*/src/**/*.mts',
    'packages/*/src/**/*.cts',
    'packages/*/src/**/*.js',
    'packages/*/src/**/*.jsx',
    'packages/*/src/**/*.mjs',
    'packages/*/src/**/*.cjs',
    '!packages/core/src/background-host/personal-settings.ts',
    '!packages/core/src/background-host/index.ts',
    '!packages/core/src/server.ts',
    ...STARTUP_READER_IMPORTERS.map((path) => `!${path}`),
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test.cts',
    '!**/*.test.js',
    '!**/*.test.jsx',
    '!**/*.test.mjs',
    '!**/*.test.cjs',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.test-helper.mts',
    '!**/*.test-helper.cts',
    '!**/*.test-helper.js',
    '!**/*.test-helper.jsx',
    '!**/*.test-helper.mjs',
    '!**/*.test-helper.cjs',
    '!**/*.type-tests.ts',
    '!**/*.type-tests.tsx',
    '!**/*.e2e.ts',
    'lint-plugins/ok-rules/__fixtures__/no-personal-settings-startup-reader-import.fixture.tsx',
  ],
  'no-doclog-bypass': [
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mts',
    'packages/**/*.cts',
    '!packages/sqlite-storage/src/doclog/**',
    '!packages/sqlite-storage/src/persistence/payloads.ts',
    '!packages/sqlite-storage/src/db/migrations.generated.ts',
    '!packages/sqlite-storage/src/db/migrations-checkpoint.generated.ts',
    '!packages/sqlite-storage/src/db/doc-log-state-scenario.test-helper.ts',
    '!packages/sqlite-storage/src/db/old-who-columns-scenario.test-helper.ts',
    '!packages/sqlite-storage/src/namespace/content-modified-scenario.test-helper.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    'lint-plugins/ok-rules/__fixtures__/no-doclog-bypass.fixture.tsx',
  ],
  'no-unchecked-executable-bit-write': [
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mts',
    'packages/**/*.cts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test-helper.ts',
    '!**/*.e2e.ts',
    'lint-plugins/ok-rules/__fixtures__/no-unchecked-executable-bit-write.fixture.tsx',
  ],
  'playwright-prefer-to-have-count': [
    'packages/app/tests/stress/**/*.e2e.ts',
    'packages/app/tests/a11y/**/*.e2e.ts',
    'lint-plugins/ok-rules/__fixtures__/playwright-prefer-to-have-count.fixture.tsx',
  ],
  'no-runtime-profile-capability-proxy': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/desktop/src/**/*.ts',
    'packages/desktop/src/**/*.tsx',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.type-tests.ts',
    '!**/*.type-tests.tsx',
    '!**/*.e2e.ts',
    ...Object.keys(RUNTIME_PROFILE_CAPABILITY_ALLOWLIST).map((path) => `!${path}`),
    'lint-plugins/ok-rules/__fixtures__/no-runtime-profile-capability-proxy.fixture.tsx',
  ],
  'no-document-name-guess': [
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mts',
    'packages/**/*.cts',
    'packages/**/*.mjs',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test.cts',
    '!**/*.test.mjs',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.test-helper.mts',
    '!**/*.test-helper.cts',
    '!**/*.test-helper.mjs',
    '!**/*.e2e.ts',
    '!**/*.type-tests.ts',
    '!**/tests/**',
    '!**/test-support/**',
    'lint-plugins/ok-rules/__fixtures__/no-document-name-guess.fixture.tsx',
  ],
  'no-raw-uuid-validator': [
    'packages/**/*.ts',
    'packages/**/*.tsx',
    'packages/**/*.mts',
    'packages/**/*.cts',
    'packages/**/*.mjs',
    '!packages/core/src/resource-id-format.ts',
    '!packages/core/src/resource-id-suffix.ts',
    '!packages/core/src/resource-ids.ts',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.test.mts',
    '!**/*.test.cts',
    '!**/*.test.mjs',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    '!**/*.test-helper.mts',
    '!**/*.test-helper.cts',
    '!**/*.test-helper.mjs',
    '!**/*.e2e.ts',
    '!**/*.type-tests.ts',
    '!**/tests/**',
    '!**/test-support/**',
    'lint-plugins/ok-rules/__fixtures__/no-raw-uuid-validator.fixture.tsx',
  ],
  'no-unconverted-git-pathspec': [
    'packages/core/src/**/*.ts',
    'packages/server/src/**/*.ts',
    'packages/cli/src/**/*.ts',
    'packages/desktop/src/**/*.ts',
    '!packages/core/src/git-pathspec.ts',
    '!**/*.test.ts',
    '!**/*.test-helper.ts',
    'lint-plugins/ok-rules/__fixtures__/no-unconverted-git-pathspec.fixture.tsx',
  ],
  'no-raw-html-interactive-element': [
    'packages/app/src/**/*.tsx',
    'packages/desktop/src/**/*.tsx',
    'packages/plugin/src/**/*.tsx',
    '!packages/app/src/editor/**',
    '!packages/app/src/components/ui/**',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-raw-html-interactive-element.fixture.tsx',
  ],
  'no-themeless-pierre-diff': [
    'packages/app/src/**/*.tsx',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-themeless-pierre-diff.fixture.tsx',
  ],
  'no-unwrapped-user-facing-string': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/desktop/src/**/*.ts',
    'packages/desktop/src/**/*.tsx',
    'packages/plugin/src/**/*.ts',
    'packages/plugin/src/**/*.tsx',
    '!packages/app/src/components/ui/**',
    '!packages/desktop/src/main/**',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.stories.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-unwrapped-user-facing-string.fixture.tsx',
  ],
  'no-physical-direction-utility': [
    'packages/app/src/**/*.tsx',
    'packages/desktop/src/**/*.tsx',
    'packages/plugin/src/**/*.tsx',
    '!packages/app/src/editor/**',
    '!packages/app/src/components/ui/**',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-physical-direction-utility.fixture.tsx',
  ],
  'no-fixed-palette-color': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/desktop/src/**/*.ts',
    'packages/desktop/src/**/*.tsx',
    'packages/plugin/src/**/*.ts',
    'packages/plugin/src/**/*.tsx',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-fixed-palette-color.fixture.tsx',
  ],
  'no-native-renderer-dialog': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    'packages/plugin/src/**/*.ts',
    'packages/plugin/src/**/*.tsx',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-native-renderer-dialog.fixture.tsx',
  ],
  'no-raw-error-toast': [
    'packages/app/src/**/*.ts',
    'packages/app/src/**/*.tsx',
    '!**/*.test.ts',
    '!**/*.test.tsx',
    '!**/*.dom.test.tsx',
    '!**/*.test-helper.ts',
    '!**/*.test-helper.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-raw-error-toast.fixture.tsx',
  ],
  'no-raw-browser-storage': [
    ...BROWSER_STORAGE_RULE_ROOTS.flatMap((root) =>
      SOURCE_EXTENSIONS.map((extension) => `${root}/**/*.${extension}`),
    ),
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `!**/*${suffix}`),
    'lint-plugins/ok-rules/__fixtures__/no-raw-browser-storage.fixture.tsx',
  ],
  'no-unchecked-page-list-double': [
    'packages/app/src/**/*.dom.test.ts',
    'packages/app/src/**/*.dom.test.tsx',
    'packages/app/tests/**/*.dom.test.ts',
    'packages/app/tests/**/*.dom.test.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.fixture.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-unchecked-page-list-double.unpinned.fixture.tsx',
  ],
  'no-direct-capability-read': [
    'packages/*/src/**/*.ts',
    'packages/*/src/**/*.tsx',
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `!**/*${suffix}`),
    '!**/*.stories.tsx',
    '!packages/core/src/public-api/capability-list.ts',
    '!packages/core/src/public-api/capabilities.ts',
    '!packages/core/src/public-api/brain-permissions.ts',
    '!packages/server/src/page-open-limit-protocol.ts',
    'lint-plugins/ok-rules/__fixtures__/no-direct-capability-read.fixture.tsx',
  ],
  'no-hand-kept-operation-list': [
    ...API_CODE_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/no-hand-kept-operation-list.fixture.tsx',
  ],
  'no-hand-written-api-path': [
    ...API_CODE_SOURCES,
    'lint-plugins/ok-rules/__fixtures__/no-hand-written-api-path.fixture.tsx',
  ],
  'no-workspace-role-parse': [
    ...WORKSPACE_ROLE_RULE_ROOTS.flatMap((root) =>
      SOURCE_EXTENSIONS.map((extension) => `${root}/**/*.${extension}`),
    ),
    ...WORKSPACE_ROLE_READING_MODULES.map((module) => `!${module}`),
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `!**/*${suffix}`),
    '!**/*.stories.tsx',
    'lint-plugins/ok-rules/__fixtures__/no-workspace-role-parse.fixture.tsx',
  ],
};

export function isInScope(ruleName, relPath, table = RULE_SCOPES) {
  const globs = table[ruleName];
  if (!globs) {
    if (table === RULE_SCOPES && UNSCOPED_RULES.has(ruleName)) return true;
    throw new Error(
      `ok-rules: rule '${ruleName}' has no entry in the scope table it was looked up in, ` +
        'and is not in UNSCOPED_RULES. Add it to one. Defaulting to in-scope-everywhere would ' +
        'silently widen a scoped rule across the whole tree.',
    );
  }
  const path = normalizeRelativePath(relPath);
  let included = false;
  for (const glob of globs) {
    if (glob.startsWith('!')) {
      if (matches(glob.slice(1), path)) return false;
    } else if (!included && matches(glob, path)) {
      included = true;
    }
  }
  return included;
}

export function canonicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    const parent = dirname(path);
    if (parent === path) return path;
    return join(canonicalPath(parent), basename(path));
  }
}

export function scopedFilename(context, canonicalRoot) {
  const absolute = canonicalPath(context.physicalFilename ?? context.filename);
  return normalizeRelativePath(relative(canonicalRoot, absolute));
}

export function scoped(ruleName, rule, repoRoot, table = RULE_SCOPES) {
  const canonicalRoot = canonicalPath(repoRoot);
  return {
    ...rule,
    create(context) {
      if (!isInScope(ruleName, scopedFilename(context, canonicalRoot), table)) return {};
      return rule.create(context);
    },
  };
}

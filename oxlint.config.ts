import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type OxlintOverride } from 'oxlint';
import { docsUrl } from './lint-plugins/ok-rules/docs.mjs';
import { CLOUD_WEB_UI_FOLDERS } from './lint-plugins/ok-rules/scope.mjs';
import { TEST_ONLY_SOURCE_SUFFIXES } from './test-support/test-only-source-file.mjs';

export const MAIN_CLOUD_AUTH_IMPORTS = [
  'accountTokenOrThrow',
  'createRemoteAccountAuth',
  'NativeAccountAuth',
  'describeCloudError',
  'fetchCloudRelease',
  'trustedCloudOrigin',
  'nativeMcpResource',
];

const PER_BRAIN_SIGN_IN_HOME =
  'Per-brain Cloud sign-in, its credential and its principal belong to the background process (packages/cli/src/background-host/, packages/daemon/src/bindings/credential.ts); main reads a brain through the local endpoint (packages/desktop/src/main/endpoint-client/), and uses the signed-in account token only for the hosted notification poll and convert, and the signed link of a file only to download that file. See specs/2026-11-10-desktop-window-shell/SPEC.md, section 9.6, "No Cloud credential in main".';

const mainCloudCredentialImports = {
  paths: [
    {
      name: '@inkeep/openknowledge-core/cloud-auth',
      allowImportNames: MAIN_CLOUD_AUTH_IMPORTS,
      message: `Main imports from this module only the signed-in account's names: ${MAIN_CLOUD_AUTH_IMPORTS.join(', ')}. ${PER_BRAIN_SIGN_IN_HOME}`,
    },
    {
      name: '@inkeep/openknowledge-daemon/bindings',
      importNames: ['CloudCredential', 'CloudWindowlessSignIn'],
      message: PER_BRAIN_SIGN_IN_HOME,
    },
    {
      name: '@inkeep/openknowledge-core',
      importNames: ['PrincipalSuccessSchema'],
      message: PER_BRAIN_SIGN_IN_HOME,
    },
    {
      name: '@inkeep/openknowledge-core/schemas/api',
      importNames: ['PrincipalSuccessSchema'],
      message: PER_BRAIN_SIGN_IN_HOME,
    },
    {
      name: '@inkeep/openknowledge-core/brain-discovery',
      importNames: ['PrincipalSuccessSchema'],
      message: PER_BRAIN_SIGN_IN_HOME,
    },
  ],
};

export const MAIN_CLOUD_CREDENTIAL_WHOLE_MODULE_MESSAGE =
  'Main imports this module only by name, so the ban on per-brain Cloud credential code can check each name.';

const mainCloudCredentialSyntax = mainCloudCredentialImports.paths.flatMap(({ name }) =>
  ['ImportExpression', 'TSImportType'].map((node) => ({
    selector: `${node}[source.value='${name}']`,
    message: `${MAIN_CLOUD_CREDENTIAL_WHOLE_MODULE_MESSAGE} ${PER_BRAIN_SIGN_IN_HOME}`,
  })),
);

const restrictedSyntax = [
  {
    selector:
      "CallExpression[callee.name='useEffect'] UnaryExpression[operator='typeof'] > Identifier[name='window']",
    message:
      "Do not use `typeof window !== 'undefined'` inside useEffect; useEffect already runs client-side.",
  },
  {
    selector:
      "CallExpression[callee.name='useLayoutEffect'] UnaryExpression[operator='typeof'] > Identifier[name='window']",
    message:
      "Do not use `typeof window !== 'undefined'` inside useLayoutEffect; useLayoutEffect already runs client-side.",
  },
  {
    selector:
      "CallExpression[callee.object.name='vi'][callee.property.name='doMock'] Literal[value='@/components/ui/tooltip'], CallExpression[callee.object.name='vi'][callee.property.name='mock'] Literal[value='@/components/ui/tooltip']",
    message:
      'Do not mock tooltip primitives. Import TooltipProvider and wrap the rendered component instead.',
  },
];

const noRequireInTests = {
  selector: "CallExpression[callee.name='require'], CallExpression[callee.object.name='require']",
  message:
    'require() is not available in an ESM test module. Use a static import or await import(); for a native/CJS addon use createRequire(import.meta.url) bound to a name other than "require" (e.g. require_).',
};

const noLazyAssetSniffInApp = {
  name: '@inkeep/openknowledge-core/asset-type',
  importNames: ['cloudAssetClassFor', 'assetClassOfBytes'],
  message:
    'These sniffers load file-type with an on-demand import(). In the browser that chunk fetch fails offline, and older engines keep a failed chunk failed until the tab reloads, so cloud uploads keep failing after the tab is back online. Import cloudAssetClassFor from @inkeep/openknowledge-core/asset-type-eager, which bundles the detector with the upload code.',
};

const Y_PROSEMIRROR_MESSAGE =
  "Import the Yjs binding from @tiptap/y-tiptap, as editor-cache.ts does. y-prosemirror makes its own PluginKey('y-sync') when it loads, so an app that loads both has two keys, and Y.UndoManager's trackedOrigins matching silently stops working.";

const noYProsemirror = { name: 'y-prosemirror', message: Y_PROSEMIRROR_MESSAGE };
const noYProsemirrorSubpath = { regex: '^y-prosemirror/', message: Y_PROSEMIRROR_MESSAGE };

const HANDOFF_DISPATCH_MESSAGE =
  'Dispatch an outbound hand-off through useHandoffDispatch().dispatch(), which runs ExternalHandoffGate (the install check, the connection prompt, focus restore). Only lib/handoff and components/handoff import the dispatch primitives directly.';

const handoffDispatchImports = ['@/lib/handoff/dispatch', '@/lib/handoff/open-external'].map(
  (name) => ({ name, message: HANDOFF_DISPATCH_MESSAGE }),
);

export const HANDOFF_DISPATCH_HOMES = [
  'packages/app/src/components/handoff/**',
  'packages/app/src/lib/handoff/**',
];

const appSourceImports = {
  paths: [noLazyAssetSniffInApp, noYProsemirror],
  patterns: [noYProsemirrorSubpath],
};

const ROUTE_PRIMITIVE_MESSAGE =
  'Decide whether a file is a page, a stored file or out of scope with routeAndAdmit or fileRouteOfName from @inkeep/openknowledge-core/route-admit, so every sync and upload door routes a file the same way. An extension list or the page-extension test is not a routing rule.';

const routePrimitiveImports = {
  paths: [
    {
      name: '@inkeep/openknowledge-core',
      importNames: ['ASSET_EXTENSIONS', 'CLOUD_ASSET_EXTENSIONS', 'isMarkdownDocFile'],
      message: ROUTE_PRIMITIVE_MESSAGE,
    },
    {
      name: '@inkeep/openknowledge-core/asset-constants',
      importNames: ['ASSET_EXTENSIONS', 'isMarkdownDocFile'],
      message: ROUTE_PRIMITIVE_MESSAGE,
    },
    {
      name: '@inkeep/openknowledge-core/asset-type',
      importNames: ['CLOUD_ASSET_EXTENSIONS'],
      message: ROUTE_PRIMITIVE_MESSAGE,
    },
    {
      name: '@inkeep/openknowledge-server',
      importNames: ['isSupportedDocFile'],
      message: ROUTE_PRIMITIVE_MESSAGE,
    },
  ],
  patterns: [
    {
      group: ['**/doc-extensions', '**/doc-extensions.ts'],
      importNames: ['isSupportedDocFile'],
      message: ROUTE_PRIMITIVE_MESSAGE,
    },
  ],
};

export const ROUTE_ADMIT_CONSUMERS = [
  'packages/app/src/components/FileTree.tsx',
  'packages/app/src/components/NewItemDialog.tsx',
  'packages/app/src/editor/image-upload/cloud-markdown-import.ts',
  'packages/app/src/editor/image-upload/cloud-upload-queue.ts',
  'packages/app/src/lib/acp/open-file-attachment.ts',
  'packages/app/src/lib/create-page-request.ts',
  'packages/app/src/lib/pending-brain-pages.ts',
  'packages/app/src/lib/brain-paths.ts',
  'packages/cli/src/commands/open-in-app.ts',
  'packages/cli/src/commands/upload.ts',
  'packages/cli/src/brain/local-upload.ts',
  'packages/daemon/src/asset-model.ts',
  'packages/daemon/src/disk-links.ts',
  'packages/daemon/src/document-size.ts',
  'packages/daemon/src/folder-scope.ts',
  'packages/daemon/src/folder-walk.ts',
  'packages/daemon/src/lane.ts',
  'packages/daemon/src/seed-imported-binding.ts',
  'packages/daemon/src/sync-coordinator.ts',
  'packages/desktop/src/main/cloud/asset-file-actions.ts',
  'packages/desktop/src/main/cloud/asset-write.ts',
  'packages/desktop/src/main/cloud/render-scheme.ts',
  'packages/local-brain/src/cloud-export.ts',
  'packages/local-brain/src/cloud-scan.ts',
  'packages/local-brain/src/file-sync.ts',
  'packages/server/src/acp/attachment-blocks.ts',
  'packages/server/src/bash/crdt-fs.ts',
  'packages/server/src/folder-route-scope.ts',
  'packages/server/src/mcp/brain/tools/upload.ts',
  'packages/server/src/brain-create-route.ts',
  'packages/server/src/brain-pages/import.ts',
  'packages/server/src/brain-pages/move.ts',
  'packages/server/src/file-listing.ts',
  'packages/server/src/local-uploads.ts',
  'packages/server/src/skills-served/studio-writes.ts',
  'packages/server/src/storage/admit-doc-name.ts',
  'packages/server/src/stored-file-to-document.ts',
  'packages/server/src/stored-text-file-migration.ts',
  'packages/sqlite-storage/src/brain-import/apply.ts',
  'packages/sqlite-storage/src/registry/catalog/plan.ts',
  'packages/sqlite-storage/src/registry/registry.ts',
  'packages/sqlite-storage/src/registry/symlink-records.ts',
];

export const COLLABORATION_CORE_MODULES = [
  'packages/server/src/agent-presence.ts',
  'packages/server/src/agent-sessions.ts',
  'packages/server/src/bridge-intake.ts',
  'packages/server/src/bridge-watchdog.ts',
  'packages/server/src/cc1-broadcast.ts',
  'packages/server/src/server-observers.ts',
];

const HOST_FILESYSTEM_MESSAGE =
  'The collaboration core also runs inside the Cloud Worker, where nodejs_compat gives node:fs and node:path an in-memory file system, so a read or write here silently misses storage. Keep host file access in the host that calls these modules.';

const HOST_FILESYSTEM_MODULES = ['fs', 'fs/promises', 'path', 'path/promises'].flatMap((module) =>
  [module, `node:${module}`].map((name) => ({ name, message: HOST_FILESYSTEM_MESSAGE })),
);

const noWallClockInBridgeObservers = {
  selector:
    "Identifier[name=/^set(Timeout|Interval)$/], MemberExpression[object.name='sched'][property.name=/^clear(Timeout|Interval)$/], MemberExpression[object.property.name='sched'][property.name=/^clear(Timeout|Interval)$/], Identifier[name='Scheduler']",
  message:
    "Bridge observers dispatch on settlement, from doc.on('afterAllTransactions'), never from a wall-clock timer or an injected Scheduler: a timer makes Observer A and B depend on timing and diverge under load (precedent #bridge-invariants-enforced(settlement-based-propagation)). Do the deferred work in the settlement handler.",
};

const noBridgeMenuListener = {
  selector:
    "MemberExpression[property.name='onMenuAction'], MemberExpression[property.value='onMenuAction']",
  message:
    'Subscribe to native menu actions with subscribeLocalMenuAction() from lib/local-menu-action-bus. Its forwarder is the one bridge.onMenuAction listener: it holds an action until its handler mounts, delivers it once and never holds a destructive one, and a second direct listener fires each menu action twice.',
};

export const LOCAL_MENU_ACTION_BUS = 'packages/app/src/lib/local-menu-action-bus.ts';
export const BROWSER_STORAGE_ACCESSOR_FILES = [
  'packages/app/src/lib/browser-storage/web-storage.ts',
];
const appSourceSyntax = [...restrictedSyntax, noBridgeMenuListener];

const APP_BRIDGE_OBSERVER = 'packages/app/src/editor/observers.ts';
const SERVER_BRIDGE_OBSERVER = 'packages/server/src/server-observers.ts';
export const BRIDGE_OBSERVER_FILES = [APP_BRIDGE_OBSERVER, SERVER_BRIDGE_OBSERVER];

const SOURCE_POLISH_MESSAGE =
  'Source polish restyles text where it stands: every source character stays visible and cursor-reachable, and Cmd+A then Cmd+C copies the source byte for byte (precedent #no-hidden-content). Decoration.replace hides the characters it covers and atomicRanges makes the cursor skip them; use Decoration.mark, Decoration.line or Decoration.widget({ side: 1 }).';

const noHiddenTextInSourcePolish = {
  selector:
    "MemberExpression[object.name='Decoration'][property.name='replace'], MemberExpression[object.name='Decoration'][property.value='replace'], Identifier[name='atomicRanges'], Literal[value='atomicRanges']",
  message: SOURCE_POLISH_MESSAGE,
};

export const SOURCE_POLISH_DIR = 'packages/app/src/editor/source-polish';

const EDITOR_LIFECYCLE = '/^(mount|unmount)$/';

const editorReceiver = (field: string) =>
  `:matches(${['', '.property', '.expression', '.expression.property', '.expression.expression', '.expression.expression.property'].map((path) => `[${field}${path}.name=/editor$/]`).join(', ')})`;

const editorLifecycleKey = (field: string) =>
  `:matches([${field}.value=${EDITOR_LIFECYCLE}], [${field}.expression.value=${EDITOR_LIFECYCLE}], [${field}.expression.expression.value=${EDITOR_LIFECYCLE}], [${field}.quasis.0.value.cooked=${EDITOR_LIFECYCLE}], :not([${field}.type='Literal']):not([${field}.type='TemplateLiteral'][${field}.expressions.length=0]):not([${field}.expression.type='Literal']):not([${field}.expression.expression.type='Literal']))`;

const editorLifecyclePatternEntry = `:matches(RestElement, Property[computed=false]:matches([key.name=${EDITOR_LIFECYCLE}], [key.value=${EDITOR_LIFECYCLE}]), Property[computed=true]${editorLifecycleKey('key')})`;

const EDITOR_LIFECYCLE_MESSAGE =
  "Never reach editor.mount() or editor.unmount() here, by name, computed key or destructuring: @tiptap/extension-drag-handle reads editor.view.dom.parentElement from its view() callback, which hits TipTap's throwing proxy while the replacement EditorView is mid-construction. Reparent editor.editorView.dom instead.";

const noEditorLifecycleCalls = [
  `MemberExpression${editorReceiver('object')}:matches([computed=false][property.name=${EDITOR_LIFECYCLE}], [computed=true]${editorLifecycleKey('property')})`,
  `VariableDeclarator${editorReceiver('init')} > ObjectPattern > ${editorLifecyclePatternEntry}`,
  `AssignmentExpression${editorReceiver('right')} > ObjectPattern > ${editorLifecyclePatternEntry}`,
].map((selector) => ({ selector, message: EDITOR_LIFECYCLE_MESSAGE }));

export const EDITOR_CACHE_IMPLEMENTATIONS = [
  'mountTiptapEditor',
  'parkTiptapEditor',
  'evictTiptapEditor',
  'evictTiptapView',
  'mountCmEditor',
  'parkCmEditor',
  'evictCmEditor',
];

const editorCacheKeepsItsImplementations = [
  ...EDITOR_CACHE_IMPLEMENTATIONS.map((name) => ({
    selector: `Program:not(:has(ExportNamedDeclaration > FunctionDeclaration[id.name='${name}']))`,
    message: `editor-cache.ts keeps its own exported ${name} implementation, so the mount and unmount ban on this file covers the code that parks and evicts editors.`,
  })),
  {
    selector: 'ExportAllDeclaration, ExportNamedDeclaration[source]',
    message:
      'editor-cache.ts re-exports nothing: the mount and unmount ban covers this file only, so cache code moved into another module and re-exported here would escape it.',
  },
];

const EDITOR_CACHE = 'packages/app/src/editor/editor-cache.ts';
const TIPTAP_EDITOR = 'packages/app/src/editor/TiptapEditor.tsx';
export const EDITOR_LIFECYCLE_FILES = [EDITOR_CACHE, TIPTAP_EDITOR];

const PLAYWRIGHT_ROOTS = ['packages/app/tests/stress', 'packages/app/tests/a11y'];
export const PLAYWRIGHT_SPECS = PLAYWRIGHT_ROOTS.map((root) => `${root}/**/*.e2e.ts`);
const PLAYWRIGHT_TREE_TESTS = PLAYWRIGHT_ROOTS.map((root) => `${root}/**/*.test.ts`);

const REMOTE_PLACEHOLDER_IMAGE =
  '/\\b(picsum\\.photos|images\\.unsplash\\.com|via\\.placeholder\\.com)\\b/i';

const noRemotePlaceholderImages = {
  selector: `Literal[value=${REMOTE_PLACEHOLDER_IMAGE}], TemplateElement[value.raw=${REMOTE_PLACEHOLDER_IMAGE}]`,
  message:
    'A remote placeholder image fails offline and its load time varies. Write a local fixture under tests/stress/_fixtures and wait with waitForImageDecoded from the ./_helpers barrel instead.',
};

const playwrightFixedWaitBan = {
  selector: "CallExpression > MemberExpression.callee[property.name='waitForTimeout']",
  message: `A fixed wait does not observe readiness. Wait for the UI state, event or request the test needs. Outside app stress and a11y, keep a required duration with \`// oxlint-disable-next-line eslint-js/no-restricted-syntax -- <reason>\`. See ${docsUrl('playwright-fixed-waits')}`,
};

const typeWrappers =
  ':matches(TSAsExpression, TSSatisfiesExpression, TSNonNullExpression, TSTypeAssertion)';

function throughTypeWrappers(selector: string, wrappers = typeWrappers): string {
  return `:matches(${selector}, ${wrappers}:has(${selector}.expression:not(:not(${wrappers}) *)))`;
}

function staticString(value: string): string {
  return `:matches(Literal[value=${value}], TemplateLiteral[expressions.length=0][quasis.0.value.cooked=${value}])`;
}

function namedProperty(field: 'key' | 'property', name: string): string {
  const literal = throughTypeWrappers(staticString(`'${name}'`));
  return `:matches([computed=false][${field}.name='${name}'], :has(> .${field}${literal}))`;
}

const networkIdle = throughTypeWrappers(staticString('/^networkidle0?$/'));
const waitForLoadState = throughTypeWrappers(
  `:matches(Identifier[name='waitForLoadState'], MemberExpression${namedProperty('property', 'waitForLoadState')})`,
  ':matches(TSAsExpression, TSSatisfiesExpression, TSNonNullExpression, TSTypeAssertion, ChainExpression, TSInstantiationExpression)',
);
const playwrightNetworkIdleBan = {
  selector: [
    `Property${namedProperty('key', 'waitUntil')}:has(> .value${networkIdle})`,
    `CallExpression:has(> .arguments:nth-child(1)${networkIdle}):has(> .callee${waitForLoadState})`,
  ].join(', '),
  message:
    'Unrelated requests can hold Playwright network idle, and a previous idle event can satisfy it too early. Wait for the state the next step needs. For request counts or absence, record from before the operation until the work that can issue those requests has settled.',
};

const playwrightSpecBans = [
  playwrightFixedWaitBan,
  playwrightNetworkIdleBan,
  {
    selector:
      "CallExpression > MemberExpression.callee[property.name='pause']:matches([object.name=/page$/], [object.property.name=/page$/])",
    message:
      'page.pause() opens the Playwright inspector and stops the run; it must not land in a committed spec.',
  },
  {
    selector:
      "CallExpression[callee.object.name='test'][callee.property.name='skip'][arguments.0.operator='==='][arguments.0.left.name='browserName'][arguments.0.right.value='webkit']",
    message: 'Specs run on WebKit too: fix the WebKit failure instead of skipping it.',
  },
  {
    selector:
      "CallExpression[callee.property.name='press']:matches([callee.object.name=/keyboard$/], [callee.object.property.name=/keyboard$/]):matches([arguments.0.value=/^Meta\\+[A-Za-z]+$/], [arguments.0.quasis.0.value.cooked=/^Meta\\+[A-Za-z]+$/])",
    message:
      "Meta+X does nothing on Linux CI. Press 'ControlOrMeta+X', which Playwright maps to Control on Linux and Windows.",
  },
  {
    selector:
      "CallExpression:matches([callee.property.name='waitForFunction'], [callee.name='waitForFunction']) > ObjectExpression:nth-child(2) > Property[key.name=/^(timeout|polling)$/]",
    message:
      "waitForFunction binds its second argument to the page function's arg, so options there are silently ignored (precedent #e2e-test-conventions(wait-for-function-options)). Pass null second: waitForFunction(fn, null, { timeout: N }).",
  },
];

export const PAGE_FUNCTION_MODULES = ['packages/app/tests/stress/_helpers/select-all-probe.ts'];

const PAGE_FUNCTION_CONTEXT =
  'page.evaluate sends a page function to the browser as its source text, where nothing else in its module exists, so a value it reaches from the module is a ReferenceError there that Node-side tests never see.';

const pageFunctionModuleShape = [
  {
    selector:
      "Program > :not(ImportDeclaration[importKind='type'], TSTypeAliasDeclaration, TSInterfaceDeclaration, ExportNamedDeclaration[exportKind='type'], ExportNamedDeclaration[declaration.type='FunctionDeclaration'])",
    message: `${PAGE_FUNCTION_CONTEXT} Keep this module to \`import type\` imports, types and its one exported page function, and move anything else the function needs inside it.`,
  },
  {
    selector:
      "Program > ExportNamedDeclaration[declaration.type='FunctionDeclaration'] ~ ExportNamedDeclaration[declaration.type='FunctionDeclaration']",
    message: `${PAGE_FUNCTION_CONTEXT} A page-function module exports one function; give a second page function a module of its own.`,
  },
];

const noInnerHelperImports = {
  patterns: [
    {
      regex: '^\\.\\.?(/[^\'"]*)?/_helpers/[a-zA-Z][\\w-]*$',
      message:
        "Import e2e helpers from the barrel ('./_helpers'), not from a file inside it, so a helper's exports stay behind one module.",
    },
  ],
};

const MIRROR_MANIFEST = new URL(
  '../../copybara/manifests/public-open-knowledge.json',
  import.meta.url,
);
const MIRROR_EXCLUDED_PACKAGE = /^public\/openknowledge\/(packages\/[^/]+)\/\*\*$/;

interface ClosedPackage {
  name: string;
  path: string;
}

const isClosedPackage = (entry: unknown): entry is ClosedPackage =>
  typeof (entry as Partial<ClosedPackage> | null)?.name === 'string' &&
  typeof (entry as Partial<ClosedPackage> | null)?.path === 'string';

function readMirrorBoundary() {
  if (!existsSync(MIRROR_MANIFEST)) return null;
  const manifest: { closedPackages?: unknown; exclude?: unknown } = JSON.parse(
    readFileSync(MIRROR_MANIFEST, 'utf8'),
  );
  const closed = manifest.closedPackages;
  const exclude = manifest.exclude;
  if (
    !Array.isArray(closed) ||
    closed.length === 0 ||
    !closed.every(isClosedPackage) ||
    !Array.isArray(exclude)
  ) {
    throw new Error(
      `${fileURLToPath(MIRROR_MANIFEST)} needs a closedPackages list of { name, path } and an exclude list: the lint ban on importing packages the public mirror does not ship is built from them.`,
    );
  }
  return {
    names: closed.map((entry) => entry.name),
    directories: closed.map((entry) => entry.path.split('/').at(-1) ?? entry.path),
    excludedPackages: exclude.flatMap((glob) => {
      const excluded = typeof glob === 'string' ? MIRROR_EXCLUDED_PACKAGE.exec(glob) : null;
      return excluded === null ? [] : [`${excluded[1]}/**`];
    }),
  };
}

const MIRROR_BOUNDARY = readMirrorBoundary();
export const UNMIRRORED_PACKAGE_SCOPES = MIRROR_BOUNDARY?.excludedPackages ?? [];

const regexAlternatives = (values: readonly string[]) =>
  values.map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

const UNMIRRORED_IMPORT_MESSAGE =
  'The public mirror does not ship this package, so an open file that imports it, even only for types, breaks the mirror install and typecheck. Keep the code in a package the mirror excludes or in a .private. file, as copybara/manifests/public-open-knowledge.json lists them.';

const unmirroredPackageImportOverrides: OxlintOverride[] =
  MIRROR_BOUNDARY === null
    ? []
    : [
        {
          files: ['packages/**/*.{mjs,cjs,js,jsx,mts,cts,ts,tsx}'],
          excludeFiles: [
            ...MIRROR_BOUNDARY.excludedPackages,
            '**/*.private.*',
            'packages/app/tests/fidelity/**',
            'packages/desktop/tests/lume-qa/**',
          ],
          rules: {
            'eslint-js/no-restricted-imports': [
              'error',
              {
                paths: MIRROR_BOUNDARY.names.map((name) => ({
                  name,
                  message: UNMIRRORED_IMPORT_MESSAGE,
                })),
                patterns: [
                  {
                    regex: `^(${regexAlternatives(MIRROR_BOUNDARY.names)})/`,
                    message: UNMIRRORED_IMPORT_MESSAGE,
                  },
                  {
                    regex: `^\\.{1,2}/(.*/)?(${regexAlternatives(MIRROR_BOUNDARY.directories)})(/|$)`,
                    message: UNMIRRORED_IMPORT_MESSAGE,
                  },
                ],
              },
            ],
          },
        },
      ];

const NO_COMMENTS_PLUGIN = './lint-plugins/no-comments/plugin.mjs';
const OK_RULES_PLUGIN = './lint-plugins/ok-rules/index.mjs';
const NO_COMMENTS_RULE = 'no-comments/no-comments';
const NO_COMMENTS_SEVERITY = 'error';

const DESIGN_DOC = 'packages/app/DESIGN.md';

export const CLOUD_WEB_UI_FILES = CLOUD_WEB_UI_FOLDERS.map((folder) => `${folder}/**`);

const CLOUD_DESIGN_SYSTEM_FILES = ['packages/app/src/cloud-web/ShellAvatar.tsx'];
const COMPONENT_CONTRACTS = [
  { pattern: '^PopoverContent$', allow: ['layout', 'spacing', 'shape'] },
  { pattern: '^Command$', allow: ['layout', 'shape'] },
  { pattern: '^Empty$', allow: ['layout', 'shape'] },
  { pattern: '^Skeleton$', allow: ['layout', 'shape'] },
  { pattern: '^Alert$', allow: ['layout', 'shadow-*'] },
  {
    pattern: '^(AlertDescription|CommandItem|FieldDescription|SidebarGroupContent)$',
    allow: ['layout', 'spacing'],
  },
];

const REACT_FILES = ['**/*.tsx', 'packages/app/src/**', 'docs/src/**'];

const CSS_HOOK_CLASSES = [
  'ok-*',
  'xterm-helper-textarea',
  'cn-*',
  'accordion-summary',
  'callout-static',
  'excalidraw-embed',
  'hljs',
  'jsx-*',
  'math',
  'math-*',
  'mermaid',
  'mermaid-*',
  'raw-mdx-fallback-cm',
  'tag-placeholder',
  'tiptap',
  'toaster',
];

export default defineConfig({
  ignorePatterns: [
    '.agents/skills/**',
    '.codex/skills/**',
    '/reports/**',
    '/specs/**',
    'lint-plugins/no-comments/__fixtures__/**',
    'lint-plugins/ok-rules/__fixtures__/**',
    'packages/app/src/routeTree.gen.ts',
    'packages/native-config/index.d.ts',
  ],
  options: {
    reportUnusedDisableDirectives: 'error',
    typeAware: true,
  },
  plugins: ['unicorn', 'typescript', 'oxc', 'react', 'jsx-a11y'],
  jsPlugins: [
    { name: 'eslint-js', specifier: 'oxlint-plugin-eslint' },
    { name: 'unicorn-js', specifier: 'eslint-plugin-unicorn' },
    NO_COMMENTS_PLUGIN,
    OK_RULES_PLUGIN,
    '@shadcn/lint',
    { name: 'tanstack-router', specifier: '@tanstack/eslint-plugin-router' },
  ],
  settings: {
    shadcn: {
      note: `Design tokens and approved exceptions: ${DESIGN_DOC}.`,
    },
  },
  rules: {
    'ok/destructive-action-variant': 'error',
    'ok/microcopy-ellipsis': 'error',
    'ok/microcopy-length': 'error',
    'ok/no-adjacent-primary-buttons': 'error',
    'ok/no-app-core-barrel-import': 'error',
    'ok/no-bare-text-beside-conditional': 'error',
    'ok/no-blocking-error-box': 'error',
    'ok/no-config-dir-literal': 'error',
    'ok/no-doclog-bypass': 'error',
    'ok/no-document-name-guess': 'error',
    'ok/no-empty-jsx-expression': 'error',
    'ok/no-fixed-palette-color': 'error',
    'ok/no-hand-kept-operation-list': 'error',
    'ok/no-handler-permission-refusal': 'error',
    'ok/no-hand-rolled-test-file-suffix': 'error',
    'ok/no-hand-rolled-spinner': 'error',
    'ok/no-hand-written-api-path': 'error',
    'ok/no-inline-settings-text-input': 'error',
    'ok/no-native-renderer-dialog': 'error',
    'ok/no-nested-card': 'error',
    'ok/no-personal-settings-startup-reader-import': 'error',
    'ok/no-personal-settings-store-import': 'error',
    'ok/no-physical-direction-utility': 'error',
    'ok/no-raw-browser-storage': 'error',
    'ok/no-raw-error-toast': 'error',
    'ok/no-raw-html-interactive-element': 'error',
    'ok/no-raw-route-hash-access': 'error',
    'ok/no-raw-route-hash-construction': 'error',
    'ok/no-raw-time-parse': 'error',
    'ok/no-raw-uuid-validator': 'error',
    'ok/no-redundant-jsx-element-braces': 'error',
    'ok/no-runtime-profile-capability-proxy': 'error',
    'ok/no-sentinel-signal-target': 'error',
    'ok/no-split-suggestion-dispatch': 'error',
    'ok/no-themeless-pierre-diff': 'error',
    'ok/no-unchecked-executable-bit-write': 'error',
    'ok/no-unchecked-page-list-double': 'error',
    'ok/no-unconverted-git-pathspec': 'error',
    'ok/no-unwrapped-user-facing-string': 'error',
    'ok/no-workspace-role-parse': 'error',
    'ok/no-direct-capability-read': 'error',
    'ok/path-conditional-map-driven-origin': 'error',
    'ok/playwright-prefer-to-have-count': 'error',
    'ok/primary-sibling-variant': 'error',
    'ok/require-lazy-with-preload': 'error',
    'ok/require-reduced-motion-guard': 'error',
    'ok/require-utf8-multipart-parser': 'error',
    'ok/require-windowshide-on-spawn': 'error',
    'ok/settings-nav-button': 'error',
    [NO_COMMENTS_RULE]: NO_COMMENTS_SEVERITY,
    'eslint/logical-assignment-operators': [
      'error',
      'always',
      {
        enforceForIfStatements: true,
      },
    ],
    'eslint-js/no-restricted-syntax': ['error', ...restrictedSyntax],
    'unicorn-js/prefer-promise-with-resolvers': 'error',
    'react/jsx-curly-brace-presence': [
      'error',
      { children: 'never', props: 'never', propElementValues: 'ignore' },
    ],
    'eslint/no-unused-vars': [
      'warn',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
      },
    ],
    'typescript/no-floating-promises': 'off',
    'eslint/no-unsafe-optional-chaining': 'off',
    'typescript/await-thenable': 'off',
    'typescript/no-implied-eval': 'off',
    'unicorn/no-invalid-fetch-options': 'off',
    'typescript/restrict-template-expressions': 'off',
    'typescript/no-base-to-string': 'off',
    'typescript/unbound-method': 'off',
    'typescript/no-misused-spread': 'off',
    'typescript/no-this-alias': 'off',
    'typescript/no-duplicate-type-constituents': 'off',
    'typescript/no-meaningless-void-operator': 'off',
    'typescript/require-array-sort-compare': 'off',
    'typescript/no-redundant-type-constituents': 'off',
    'unicorn/no-new-array': 'off',
    'eslint/no-shadow-restricted-names': 'off',
    'eslint/no-empty-pattern': 'off',
    'unicorn/no-empty-file': 'off',
    'eslint/no-control-regex': 'off',
    'oxc/erasing-op': 'off',
    'typescript/no-useless-default-assignment': 'off',
    'typescript/prefer-as-const': 'off',
    // UPSTREAM(oxlint@1.80.0): flags async loaders whose setState runs only after an await.
    'react/set-state-in-effect': 'off',
    'react-hooks/exhaustive-deps': 'off',
    // UPSTREAM(oxlint@1.80.0): reads react-hook-form callback refs as ref reads.
    'react/refs': 'off',
    'react/globals': 'off',
    // UPSTREAM(oxlint@1.80.0): flags icon lookups such as resolveLucideIcon(name), which create no component during render.
    'react/static-components': 'off',
    'react/immutability': 'off',
    'jsx-a11y/anchor-ambiguous-text': 'error',
    'jsx-a11y/anchor-is-valid': 'error',
    'jsx-a11y/click-events-have-key-events': 'error',
    'jsx-a11y/no-noninteractive-tabindex': 'error',
    'jsx-a11y/no-static-element-interactions': [
      'error',
      {
        handlers: [
          'onBlur',
          'onClick',
          'onContextMenu',
          'onDblClick',
          'onDoubleClick',
          'onDrag',
          'onDragEnd',
          'onDragEnter',
          'onDragExit',
          'onDragLeave',
          'onDragOver',
          'onDragStart',
          'onDrop',
          'onFocus',
          'onKeyDown',
          'onKeyPress',
          'onKeyUp',
          'onMouseDown',
          'onMouseEnter',
          'onMouseLeave',
          'onMouseMove',
          'onMouseOut',
          'onMouseOver',
          'onMouseUp',
        ],
      },
    ],
    'react/no-danger': 'error',
    'jsx-a11y/prefer-tag-over-role': 'off',
    'jsx-a11y/no-autofocus': 'off',
    'jsx-a11y/no-noninteractive-element-interactions': 'off',
    'jsx-a11y/interactive-supports-focus': 'off',
    'jsx-a11y/media-has-caption': 'off',
    'jsx-a11y/control-has-associated-label': 'off',
    'jsx-a11y/role-has-required-aria-props': 'off',
    'jsx-a11y/heading-has-content': 'off',
  },
  overrides: [
    {
      files: ['packages/**/*.e2e.ts'],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          playwrightFixedWaitBan,
          playwrightNetworkIdleBan,
        ],
      },
    },
    {
      files: ['**/*.{ts,tsx}'],
      rules: {
        'typescript/no-deprecated': 'error',
      },
    },
    {
      files: ['**/*.test.{ts,tsx,cts,mts,mjs}'],
      rules: {
        'eslint-js/no-restricted-syntax': ['error', ...restrictedSyntax, noRequireInTests],
      },
    },
    {
      files: ['packages/app/src/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          { ...appSourceImports, paths: [...appSourceImports.paths, ...handoffDispatchImports] },
        ],
      },
    },
    {
      files: [
        ...HANDOFF_DISPATCH_HOMES,
        ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `packages/app/src/**/*${suffix}`),
      ],
      rules: {
        'no-restricted-imports': ['error', appSourceImports],
      },
    },
    {
      files: ROUTE_ADMIT_CONSUMERS.filter((file) => !file.startsWith('packages/app/src/')),
      rules: {
        'no-restricted-imports': ['error', routePrimitiveImports],
      },
    },
    {
      files: ROUTE_ADMIT_CONSUMERS.filter((file) => file.startsWith('packages/app/src/')),
      rules: {
        'no-restricted-imports': [
          'error',
          {
            ...routePrimitiveImports,
            paths: [
              ...routePrimitiveImports.paths,
              ...appSourceImports.paths,
              ...handoffDispatchImports,
            ],
            patterns: [...routePrimitiveImports.patterns, ...appSourceImports.patterns],
          },
        ],
      },
    },
    {
      files: ['packages/app/src/**'],
      rules: {
        'eslint-js/no-restricted-modules': [
          'error',
          { paths: [noYProsemirror], patterns: ['y-prosemirror/*'] },
        ],
      },
    },
    {
      files: COLLABORATION_CORE_MODULES,
      rules: {
        'no-restricted-imports': ['error', { paths: HOST_FILESYSTEM_MODULES }],
        'eslint-js/no-restricted-modules': ['error', { paths: HOST_FILESYSTEM_MODULES }],
      },
    },
    {
      files: ['packages/app/src/**'],
      excludeFiles: [
        LOCAL_MENU_ACTION_BUS,
        'packages/app/src/**/*.{test,test-helper}.*',
        'packages/app/src/**/*.e2e.ts',
      ],
      rules: {
        'eslint-js/no-restricted-syntax': ['error', ...appSourceSyntax],
      },
    },
    {
      files: [APP_BRIDGE_OBSERVER],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...appSourceSyntax,
          noWallClockInBridgeObservers,
        ],
      },
    },
    {
      files: [SERVER_BRIDGE_OBSERVER],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          noWallClockInBridgeObservers,
        ],
      },
    },
    {
      files: [EDITOR_CACHE],
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...appSourceSyntax,
          ...noEditorLifecycleCalls,
          ...editorCacheKeepsItsImplementations,
        ],
      },
    },
    {
      files: [TIPTAP_EDITOR],
      rules: {
        'eslint-js/no-restricted-syntax': ['error', ...appSourceSyntax, ...noEditorLifecycleCalls],
      },
    },
    {
      files: [`${SOURCE_POLISH_DIR}/**`],
      excludeFiles: TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${SOURCE_POLISH_DIR}/**/*${suffix}`),
      rules: {
        'eslint-js/no-restricted-syntax': ['error', ...appSourceSyntax, noHiddenTextInSourcePolish],
      },
    },
    {
      files: PLAYWRIGHT_ROOTS.map((root) => `${root}/**/*.ts`),
      rules: {
        'eslint-js/no-restricted-syntax': ['error', ...restrictedSyntax, noRemotePlaceholderImages],
      },
    },
    {
      files: PLAYWRIGHT_TREE_TESTS,
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          noRequireInTests,
          noRemotePlaceholderImages,
        ],
      },
    },
    {
      files: PLAYWRIGHT_SPECS,
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          noRemotePlaceholderImages,
          ...playwrightSpecBans,
        ],
        'no-restricted-imports': ['error', noInnerHelperImports],
      },
    },
    {
      files: PAGE_FUNCTION_MODULES,
      rules: {
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          noRemotePlaceholderImages,
          ...pageFunctionModuleShape,
        ],
      },
    },
    ...unmirroredPackageImportOverrides,
    {
      files: ['packages/desktop/src/main/**'],
      excludeFiles: TEST_ONLY_SOURCE_SUFFIXES.map(
        (suffix) => `packages/desktop/src/main/**/*${suffix}`,
      ),
      rules: {
        'no-restricted-imports': ['error', mainCloudCredentialImports],
        'eslint-js/no-restricted-syntax': [
          'error',
          ...restrictedSyntax,
          ...mainCloudCredentialSyntax,
        ],
      },
    },
    {
      files: ROUTE_ADMIT_CONSUMERS.filter((file) => file.startsWith('packages/desktop/src/main/')),
      rules: {
        'no-restricted-imports': [
          'error',
          {
            paths: [...routePrimitiveImports.paths, ...mainCloudCredentialImports.paths],
            patterns: routePrimitiveImports.patterns,
          },
        ],
      },
    },
    {
      files: REACT_FILES,
      rules: {
        'react/rules-of-hooks': 'error',
      },
    },
    {
      files: ['packages/app/src/**'],
      rules: {
        'tanstack-router/create-route-property-order': 'error',
        'tanstack-router/route-param-names': 'error',
      },
    },
    {
      files: ['packages/app/src/**'],
      rules: {
        'shadcn/no-raw-colors': 'error',
        'shadcn/no-unknown-classes': ['error', { allow: CSS_HOOK_CLASSES }],
      },
    },
    {
      files: CLOUD_WEB_UI_FILES,
      rules: {
        'shadcn/no-arbitrary-values': ['error', { allow: ['layout', 'transition'] }],
        'shadcn/no-inline-styles': 'error',
        'shadcn/no-restyle': ['error', { allow: ['layout'], contracts: COMPONENT_CONTRACTS }],
        'shadcn/require-static-classes': 'error',
      },
    },
    {
      files: CLOUD_DESIGN_SYSTEM_FILES,
      rules: {
        'shadcn/no-restyle': 'off',
        'shadcn/require-static-classes': 'off',
      },
    },
    {
      files: BROWSER_STORAGE_ACCESSOR_FILES,
      rules: {
        'ok/no-raw-browser-storage': 'off',
      },
    },
  ],
});

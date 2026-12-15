import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, type TestContext, test } from 'vitest';
import { updateBrowserRendererIncludes } from '../../../../test-support/browser-renderer-includes.ts';

function fixtureParent() {
  const temp = realpathSync(tmpdir());
  if (!temp.split(/[\\/]/).includes('node_modules')) return temp;
  const workspaceTemp = fileURLToPath(new URL('../../../../tmp/', import.meta.url));
  mkdirSync(workspaceTemp, { recursive: true });
  const parent = realpathSync(workspaceTemp);
  assert(
    !parent.split(/[\\/]/).includes('node_modules'),
    'Renderer source fixtures need a directory outside node_modules',
  );
  return parent;
}

function absentPackage(stem: string) {
  const paths = createRequire(join(fixtureParent(), 'package.json')).resolve.paths(stem);
  assert(paths);
  let name: string;
  do {
    name = `${stem}-${randomUUID()}`;
  } while (paths.some((path) => existsSync(join(path, name))));
  return name;
}

function rendererTree(
  { onTestFinished }: TestContext,
  pkg: Record<string, Record<string, string>> = {},
) {
  const root = mkdtempSync(join(fixtureParent(), 'renderer-includes-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'packages/app');
  const src = join(app, 'src');
  mkdirSync(src, { recursive: true });
  mkdirSync(join(app, 'tests/foundation'), { recursive: true });
  writeFileSync(join(app, 'package.json'), JSON.stringify(pkg));
  return { app, src, root };
}

test('regeneration follows the first and last renderer import from a new package', (context) => {
  const { app, src } = rendererTree(context);
  const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
  writeFileSync(join(src, 'shell.ts'), "import 'shell-ui';");
  updateBrowserRendererIncludes(app, true);
  const baseline = readFileSync(output, 'utf8');
  const path = join(src, 'editor.tsx');
  writeFileSync(path, "export { Editor } from '@new/editor/react';");
  expect(updateBrowserRendererIncludes(app, false)).toMatchObject({
    status: 1,
    message: expect.stringContaining('@new/editor/react'),
  });
  expect(readFileSync(output, 'utf8')).toBe(baseline);
  updateBrowserRendererIncludes(app, true);
  expect(readFileSync(output, 'utf8')).toContain("'@new/editor/react'");
  expect(updateBrowserRendererIncludes(app, false).status).toBe(0);
  rmSync(path);
  expect(updateBrowserRendererIncludes(app, false)).toMatchObject({
    status: 1,
    message: expect.stringContaining('@new/editor/react'),
  });
  updateBrowserRendererIncludes(app, true);
  expect(readFileSync(output, 'utf8')).toBe(baseline);
});

test('checks LF and CRLF modules without rewriting their bytes', (context) => {
  const { app, src } = rendererTree(context);
  writeFileSync(join(src, 'shell.ts'), "import 'widgets/view';");
  const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
  updateBrowserRendererIncludes(app, true);
  const lf = readFileSync(output, 'utf8');
  expect(lf).not.toContain('\r');
  const crlf = lf.replaceAll('\n', '\r\n');
  writeFileSync(output, crlf);
  expect(updateBrowserRendererIncludes(app, false).status).toBe(0);
  expect(readFileSync(output, 'utf8')).toBe(crlf);

  for (const stale of [crlf.replace('] as const;', ']  as const;'), `${lf}\n`]) {
    writeFileSync(output, stale);
    const result = updateBrowserRendererIncludes(app, false);
    expect(result.status).toBe(1);
    expect(result.message).not.toMatch(/Missing |Extra |\r/);
    expect(readFileSync(output, 'utf8')).toBe(stale);
  }
  updateBrowserRendererIncludes(app, true);
  expect(readFileSync(output, 'utf8')).toBe(lf);
});

test('includes exactly the literal runtime dependencies of renderer modules', async (context) => {
  const editor = absentPackage('@local/editor');
  const devWidget = absentPackage('dev-widget');
  const optionalWidget = absentPackage('optional-widget');
  const registryWidget = absentPackage('registry-widget');
  const peerWidget = absentPackage('peer-widget');
  const consumerPeer = absentPackage('consumer-peer');
  const { app, src } = rendererTree(context, {
    dependencies: { [editor]: 'workspace:*' },
    devDependencies: { [devWidget]: 'link:../dev-widget' },
    optionalDependencies: {
      [optionalWidget]: 'workspace:*',
      [registryWidget]: '^1.0.0',
    },
    peerDependencies: {
      [editor]: '^1.0.0',
      [peerWidget]: 'file:../peer-widget',
      [consumerPeer]: '^2.0.0',
    },
  });
  const rendererSources = {
    'shell.tsx': [
      "import { render, type Theme } from 'widgets/react';",
      "import type { Model } from 'widgets/types';",
      "import { type Inline } from 'widgets/inline-type';",
      "export { type Inline } from 'widgets/inline-export';",
      "export * from 'widgets/export-all';",
      "export type * from 'widgets/export-types';",
      "export { type Color, palette } from 'widgets/palette';",
      "import 'widgets/setup';",
      "import 'widgets/style.css';",
      "import './widgets/local';",
      "import '@/widgets/local';",
      "import 'node:path';",
      `import '${editor}/view';`,
      `import '${devWidget}/view';`,
      `import '${optionalWidget}/view';`,
      `import '${peerWidget}/view';`,
      `import '${consumerPeer}/view';`,
      `import '${registryWidget}/view';`,
      "import { t } from '@lingui/core/macro';",
      "import '@lingui/core';",
      "import '@opentelemetry/api';",
      "import 'shiki/wasm';",
      "import '@excalidraw/mermaid-to-excalidraw';",
      "import '@excalidraw/mermaid-to-excalidraw/dist/index.js';",
      "import 'virtual:widgets';",
      "import 'widgets/worker?url';",
      'const example = "import \'widgets/example\'";',
      "type Plugin = typeof import('widgets/ambient');",
      'const view = () => <aside />;',
      "const load = () => import('widgets/lazy');",
      'const literal = () => import(`widgets/template`);',
      "const computed = (id: string) => import('widgets/' + id);",
    ].join('\n'),
    'editor.ts': [
      "import { palette } from 'widgets/palette';",
      "const wrapped = () => import(<string>(('widgets/wrapped' as const) satisfies string)!);",
      "const computed = (name: string) => import(<string>(('widgets/' + name) satisfies string)!);",
    ].join('\n'),
    'panels/build/index.ts': "import 'widgets/build-panel';",
    'panels/server/index.ts': "import 'widgets/server-panel';",
  };
  for (const [name, text] of Object.entries(rendererSources)) {
    const path = join(src, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const name of [
    'routeTree.gen.ts',
    'a.test.tsx',
    'a.stories.tsx',
    'a.d.ts',
    'a.test-helper.ts',
    'a.reads.ts',
  ]) {
    writeFileSync(join(src, name), "import 'widgets/test-only';");
  }
  for (const dir of ['server', 'build', 'test-utils', 'fixtures', 'panels/build/fixtures']) {
    mkdirSync(join(src, dir), { recursive: true });
    writeFileSync(join(src, dir, 'index.ts'), "import 'widgets/outside-renderer';");
  }
  const expected = [
    '@excalidraw/mermaid-to-excalidraw/dist/index.js',
    '@lingui/core',
    `${consumerPeer}/view`,
    `${peerWidget}/view`,
    `${registryWidget}/view`,
    'widgets/build-panel',
    'widgets/export-all',
    'widgets/lazy',
    'widgets/palette',
    'widgets/react',
    'widgets/server-panel',
    'widgets/setup',
    'widgets/template',
    'widgets/wrapped',
  ];
  const result = updateBrowserRendererIncludes(app, true);
  expect(result.message).toContain(
    `${Object.keys(rendererSources).length} files walked, ${expected.length} IDs derived`,
  );
  const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
  const { BROWSER_RENDERER_INCLUDES } = await import(pathToFileURL(output).href);
  expect(BROWSER_RENDERER_INCLUDES).toEqual(expected);
});

test('reports a deleted renderer list and how to regenerate it', (context) => {
  const { app, src } = rendererTree(context);
  writeFileSync(join(src, 'editor.ts'), "import 'widgets/view';");
  updateBrowserRendererIncludes(app, true);
  rmSync(join(app, 'tests/foundation/browser-renderer-includes.generated.ts'));
  const result = updateBrowserRendererIncludes(app, false);
  expect(result.status).toBe(1);
  expect(result.message).toContain('browser-renderer-includes.generated.ts is missing');
  expect(result.message).toContain('node scripts/check-browser-optimizer-includes.mjs --write');
});

test('refuses an empty or unparseable source tree before replacing a good list', (context) => {
  const { app, src } = rendererTree(context);
  const path = join(src, 'editor.ts');
  writeFileSync(path, "import 'widgets/view';");
  const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
  updateBrowserRendererIncludes(app, true);
  const good = readFileSync(output, 'utf8');
  writeFileSync(path, "import 'widgets/view';\nconst broken = ;");
  expect(() => updateBrowserRendererIncludes(app, true)).toThrow(
    'editor.ts:2:16: Expression expected.',
  );
  expect(readFileSync(output, 'utf8')).toBe(good);
  writeFileSync(path, "import type { View } from 'widgets/view';");
  expect(() => updateBrowserRendererIncludes(app, true)).toThrow(/No external renderer IDs/);
  expect(readFileSync(output, 'utf8')).toBe(good);
  rmSync(path);
  expect(() => updateBrowserRendererIncludes(app, false)).toThrow();
});

test.for([
  {
    layout: 'app link to source',
    section: 'dependencies',
    spec: 'catalog:ui',
    target: 'node_modules-backup/ui-kit',
    modules: 'packages/app/node_modules',
    importer: { dependencies: { 'ui-kit': { specifier: 'catalog:ui', version: '1.0.0' } } },
    expected: ['shell-ui'],
  },
  {
    layout: 'link into the installed store',
    section: 'devDependencies',
    spec: 'link:../../node_modules/store-kit',
    target: 'node_modules/.pnpm/store-kit@1.0.0/node_modules/store-kit',
    modules: 'packages/app/node_modules',
    importer: {
      devDependencies: {
        'ui-kit': {
          specifier: 'link:../../node_modules/store-kit',
          version: 'link:../../node_modules/store-kit',
        },
      },
    },
    expected: ['shell-ui', 'ui-kit/view'],
  },
  {
    layout: 'peer provided by the workspace root',
    section: 'peerDependencies',
    spec: '^1.0.0',
    target: 'packages/ui-kit',
    modules: 'node_modules',
    importer: {},
    expected: ['shell-ui'],
  },
])(
  'classifies $layout by its real path',
  async ({ section, spec, modules, target, importer, expected }, context) => {
    const { root, app, src } = rendererTree(context, { [section]: { 'ui-kit': spec } });
    const real = join(root, target);
    mkdirSync(real, { recursive: true });
    mkdirSync(join(root, modules), { recursive: true });
    symlinkSync(real, join(root, modules, 'ui-kit'), 'junction');
    writeFileSync(join(app, 'pnpm-lock.yaml'), JSON.stringify({ importers: { '.': importer } }));
    writeFileSync(join(src, 'view.ts'), "import 'shell-ui'; import 'ui-kit/view';");
    expect(updateBrowserRendererIncludes(app, true).status).toBe(0);
    const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
    const { BROWSER_RENDERER_INCLUDES } = await import(pathToFileURL(output).href);
    expect(BROWSER_RENDERER_INCLUDES).toEqual(expected);
  },
);

test('uses the declared spec for optional packages absent from the installation', async (context) => {
  const workspace = absentPackage('fixture-workspace');
  const link = absentPackage('fixture-link');
  const copy = absentPackage('fixture-copy');
  const catalog = absentPackage('fixture-catalog');
  const { app, src } = rendererTree(context, {
    optionalDependencies: {
      [workspace]: 'workspace:*',
      [link]: 'link:../fixture-link',
      [copy]: 'file:../fixture-copy',
      [catalog]: 'catalog:',
    },
  });
  writeFileSync(join(app, 'pnpm-lock.yaml'), 'importers: { ".": {} }');
  writeFileSync(
    join(src, 'view.ts'),
    `import '${workspace}'; import '${link}'; import '${copy}'; import '${catalog}';`,
  );
  expect(updateBrowserRendererIncludes(app, true).status).toBe(0);
  const output = join(app, 'tests/foundation/browser-renderer-includes.generated.ts');
  const { BROWSER_RENDERER_INCLUDES } = await import(pathToFileURL(output).href);
  expect(BROWSER_RENDERER_INCLUDES).toEqual([catalog, copy]);
});

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { createServer, type Plugin, type PluginOption } from 'vite';
import { describe, expect, type TestContext, test } from 'vitest';
import { RENDERER_REACT_OPTIONS } from '../../vite.renderer-transforms';
import { appBrowserVitestConfig } from '../../vitest.browser.config';

const APP_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const COMPILER_RUNTIME_IMPORT = /from "[^"]*compiler-runtime[^"]*"/;
const PRODUCT_MODULE = '/src/components/OutlinePanel.tsx';
const TEST_MODULE = '/src/components/AddPropertyNameField.browser.test.tsx';
const IMPURE_RENDER_MODULE = '/src/components/ImpureRenderStamp.tsx';
const IMPURE_RENDER_SOURCE =
  'export function ImpureRenderStamp() {\n  const now = Date.now();\n  return <time>{now}</time>;\n}\n';

function impureRenderModule(): Plugin {
  return {
    name: 'impure-render-module',
    enforce: 'pre',
    resolveId: (id) => (id.startsWith(IMPURE_RENDER_MODULE) ? id : null),
    load: (id) => (id.startsWith(IMPURE_RENDER_MODULE) ? IMPURE_RENDER_SOURCE : null),
  };
}

async function configuredTransformPlugins(): Promise<Plugin[]> {
  const plugins = await Promise.all(appBrowserVitestConfig.plugins.flat());
  return plugins.filter(
    (plugin): plugin is Plugin =>
      typeof plugin === 'object' &&
      plugin !== null &&
      'name' in plugin &&
      (plugin.name.startsWith('vite-plugin-lingui') || plugin.name.startsWith('vite:react')),
  );
}

async function transformer(context: TestContext, plugins: PluginOption[]) {
  const server = await createServer({
    configFile: false,
    root: APP_ROOT,
    logLevel: 'silent',
    plugins,
    resolve: { alias: appBrowserVitestConfig.resolve.alias },
    server: { middlewareMode: true, ws: false, preTransformRequests: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  context.onTestFinished(() => server.close());
  return async (path: string) => {
    const result = await server.environments.client.transformRequest(
      `${path}?browser-react-compiler=${randomUUID()}`,
    );
    if (result === null) throw new Error(`${path} produced no transform result`);
    return result.code;
  };
}

describe('the browser tier compiles product code as production does', () => {
  test('a product module goes through React Compiler', async (context) => {
    const transform = await transformer(context, await configuredTransformPlugins());

    expect(await transform(PRODUCT_MODULE)).toMatch(COMPILER_RUNTIME_IMPORT);
  });

  test('a test module stays out of React Compiler', async (context) => {
    const plugins = await configuredTransformPlugins();
    const linguiPasses = plugins.filter((plugin) => plugin.name.startsWith('vite-plugin-lingui'));
    const unexcluded = await transformer(context, [...linguiPasses, react(RENDERER_REACT_OPTIONS)]);

    expect(await unexcluded(TEST_MODULE)).toMatch(COMPILER_RUNTIME_IMPORT);

    const configured = await transformer(context, plugins);

    expect(await configured(TEST_MODULE)).not.toMatch(COMPILER_RUNTIME_IMPORT);
  });
});

describe('the renderer React Compiler options', () => {
  test('fail the transform of a component that calls an impure function in render', async (context) => {
    const transform = await transformer(context, [
      impureRenderModule(),
      react(RENDERER_REACT_OPTIONS),
    ]);

    await expect(transform(IMPURE_RENDER_MODULE)).rejects.toThrow(
      'Cannot call impure function during render',
    );
  });
});

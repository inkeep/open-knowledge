import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, normalizePath, type Plugin } from 'vite';
import { MERMAID_CONVERTER_PACKAGE } from '../../vite.mermaid-converter.ts';

const converterAdapter = fileURLToPath(new URL('../lib/excalidraw-mermaid.ts', import.meta.url));
const entryPath = 'src/build/mermaid-layout-entry.ts';

async function bundleRenderer(root: string) {
  const entry = normalizePath(join(root, entryPath));
  const packageRequire = createRequire(join(root, 'package.json'));
  const mermaidPackage = packageRequire.resolve('mermaid/package.json');
  const mermaidEntry = normalizePath(join(dirname(mermaidPackage), 'dist/mermaid.core.mjs'));
  const purifierDir = normalizePath(dirname(createRequire(mermaidPackage).resolve('dompurify')));
  const result = await build({
    root,
    configFile: false,
    publicDir: false,
    envDir: false,
    logLevel: 'silent',
    build: {
      write: false,
      modulePreload: false,
      rolldownOptions: {
        input: entry,
        output: { format: 'iife', codeSplitting: false, comments: { legal: true } },
      },
    },
  });
  if (Array.isArray(result) || !('output' in result))
    throw new Error('Expected a single layout build');
  const { output } = result;
  const chunk = output[0];
  if (
    output.length !== 1 ||
    chunk?.type !== 'chunk' ||
    normalizePath(chunk.facadeModuleId ?? '') !== entry ||
    chunk.imports.length ||
    chunk.dynamicImports.some((file) => file !== chunk.fileName) ||
    !chunk.moduleIds.some((id) => normalizePath(id) === mermaidEntry) ||
    !chunk.moduleIds.some((id) => normalizePath(id).startsWith(`${purifierDir}/`))
  ) {
    throw new Error('Incomplete diagram layout bundle');
  }
  const hash = createHash('sha384').update(chunk.code);
  const integrity = `sha384-${hash.copy().digest('base64')}`;
  const fileName = `assets/mermaid-layout-${hash.digest('hex')}.js`;
  return { code: chunk.code, integrity, fileName };
}

export function mermaidLayoutPlugin(): Plugin {
  let root: string;
  let base: string;
  let building = false;
  let descriptorId: string;
  let resource: ReturnType<typeof bundleRenderer> | undefined;
  let served: Awaited<ReturnType<typeof bundleRenderer>> | undefined;
  return {
    name: 'ok:mermaid-layout',
    enforce: 'pre',
    resolveId(id) {
      if (this.environment.config.consumer === 'client' && id === MERMAID_CONVERTER_PACKAGE)
        return converterAdapter;
    },
    configEnvironment(name, config) {
      if ((config.consumer ?? (name === 'client' ? 'client' : 'server')) !== 'client') return;
      return {
        optimizeDeps: {
          rolldownOptions: {
            plugins: [
              {
                name: 'ok:mermaid-host-imports',
                resolveId(id) {
                  if (id === MERMAID_CONVERTER_PACKAGE)
                    return { id: converterAdapter, external: 'absolute' };
                },
              },
            ],
          },
        },
      };
    },
    configResolved(config) {
      ({ root, base } = config);
      building = config.command === 'build';
      descriptorId = `${normalizePath(join(root, entryPath))}?layout-asset`;
    },
    async load(id) {
      if (id !== descriptorId) return;
      resource ??= bundleRenderer(root);
      const pending = resource;
      let asset: Awaited<typeof pending>;
      try {
        asset = await pending;
      } catch (error) {
        if (resource === pending) resource = undefined;
        throw error;
      }
      if (resource !== pending) throw new Error('Diagram layout inputs changed during preparation');
      served = asset;
      const url = building
        ? `import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: 'asset', fileName: asset.fileName, source: asset.code })}`
        : JSON.stringify(base + asset.fileName);
      return `export const url = ${url}; export const integrity = ${JSON.stringify(asset.integrity)};`;
    },
    hotUpdate({ file, timestamp }) {
      if (this.environment.name !== 'client') return;
      if (
        file !== normalizePath(join(root, entryPath)) &&
        file !== normalizePath(join(root, 'src/lib/zod-jitless.ts'))
      )
        return;
      resource = undefined;
      const graph = this.environment.moduleGraph;
      const descriptor = graph.getModuleById(descriptorId);
      if (descriptor) {
        graph.invalidateModule(descriptor, new Set(), timestamp, true);
        this.environment.hot.send({ type: 'full-reload' });
        return [];
      }
    },
    configureServer(server) {
      server.watcher.add([join(root, entryPath), join(root, 'src/lib/zod-jitless.ts')]);
      server.middlewares.use((req, res, next) => {
        if (!served || req.url !== base + served.fileName) return next();
        res.setHeader('content-type', 'text/javascript; charset=utf-8');
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
        res.end(served.code);
      });
    },
  };
}

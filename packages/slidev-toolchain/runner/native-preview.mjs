import { timingSafeEqual } from 'node:crypto';
import { readFile, symlink } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSlideCompileGate, restrictSlideMarkdown } from './compile-gate.mjs';
import { slidevEntryPath, slidevPackageRoot } from './slidev-path.mjs';

const option = (name) => {
  const at = process.argv.indexOf(name, 3);
  return at === -1 ? undefined : process.argv[at + 1];
};
const payloadRoot = option('--payload');
const port = Number(option('--port'));
const secret = process.env.OK_SLIDEV_COMPILER_TOKEN;
if (
  !payloadRoot ||
  !isAbsolute(payloadRoot) ||
  !secret ||
  !/^[a-f0-9]{64}$/.test(secret) ||
  port !== 0 ||
  !process.send ||
  !process.connected
)
  throw new Error('Invalid private compiler invocation');
process.once('disconnect', () => process.exit(0));
delete process.env.OK_SLIDEV_COMPILER_TOKEN;
const preset = process.env.OK_SLIDEV_PRESET ?? 'default';
delete process.env.OK_SLIDEV_PRESET;
if (preset !== 'default' && preset !== 'none') throw new Error('Invalid compiler preset');
const entry = slidevEntryPath(process.argv[2]);
const payloadModule = join(payloadRoot, 'payload.mjs');
const { createDataUtils, createServer, parser, resolveOptions } = await import(
  pathToFileURL(payloadModule).href
);
const lookup = createRequire(payloadModule);
const cliLookup = createRequire(lookup.resolve('@slidev/cli/package.json'));
const clientLookup = createRequire(cliLookup.resolve('@slidev/client/package.json'));
const fontRoot = resolve(dirname(clientLookup.resolve('katex/package.json')), 'dist/fonts');
await symlink(
  join(payloadRoot, 'node_modules'),
  resolve(process.cwd(), 'node_modules'),
  process.platform === 'win32' ? 'junction' : 'dir',
);
const key = Buffer.from(secret);
const admitted = (request) => {
  const provided = request.headers['openknowledge-slidev-compiler'];
  return (
    typeof provided === 'string' &&
    Buffer.byteLength(provided) === key.length &&
    timingSafeEqual(Buffer.from(provided), key)
  );
};
const unocssStylesheetPaths = new Set([
  '/__uno.css',
  '/__uno_preflights.css',
  '/__uno_typography.css',
  '/__uno_shortcuts.css',
]);
const resource = (raw) => {
  try {
    if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\r\n]/.test(raw)) return false;
    const url = new URL(raw, 'http://private.invalid');
    const path = decodeURIComponent(url.pathname);
    return (
      !/[\\\0]/.test(path) &&
      (!path.startsWith('/__') || unocssStylesheetPaths.has(path)) &&
      !path.startsWith('/@slidev-monaco-types/') &&
      !/(?:^|\/)(?:package\.json|vite\.config\.[^/]+)$/.test(path) &&
      !path.endsWith('.map') &&
      (!path.endsWith('.md') ||
        ((path === '/@slidev/title-renderer.md' ||
          (/__slidev_\d+\.md$/.test(path) && !/^\/@[^/]*\//.test(path))) &&
          [...url.searchParams.keys()].every((name) => name === 'import' || name === 't'))) &&
      !['raw', 'url', 'monaco-types'].some((name) => url.searchParams.has(name))
    );
  } catch {
    return false;
  }
};
const upgrades = createHttpServer();
let vite;
const server = createHttpServer((request, response) => {
  if (!admitted(request)) {
    response.writeHead(401).end();
    return;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405).end();
    return;
  }
  if (!resource(request.url ?? '/')) {
    response.writeHead(404).end();
    return;
  }
  vite.middlewares(request, response, () => response.writeHead(404).end());
});
server.on('upgrade', (request, socket, head) => {
  let valid = false;
  try {
    const raw = request.url ?? '/';
    const url = new URL(raw, 'http://private.invalid');
    valid =
      admitted(request) &&
      raw.startsWith('/') &&
      !raw.startsWith('//') &&
      url.pathname === '/' &&
      request.headers['sec-websocket-protocol'] === 'vite-hmr' &&
      [...url.searchParams.keys()].every((name) => name === 'token');
  } catch {}
  if (!valid) {
    socket.destroy();
    return;
  }
  upgrades.emit('upgrade', request, socket, head);
});
const theme =
  preset === 'none'
    ? 'none'
    : slidevPackageRoot(lookup.resolve('@slidev/theme-default/package.json'));
const options = await resolveOptions({ entry, base: '/', theme, inspect: false }, 'dev');
options.data.features.katex = true;
options.utils = await createDataUtils(options);
options.utils.iconsResolvePath = [];
const bundledIcons = {};
for (const name of ['carbon', 'ph', 'svg-spinners']) {
  const file = resolve(options.cliRoot, '../../@iconify-json', name, 'icons.json');
  const collection = JSON.parse(await readFile(file, 'utf8'));
  bundledIcons[name] = () => collection;
}
const gate = createSlideCompileGate(options, (check) =>
  process.send({ type: 'ok-slidev-checked/1', ...check }),
);
vite = await createServer(
  options,
  {
    configFile: false,
    cacheDir: resolve(process.cwd(), '.vite'),
    plugins: [gate.plugin],
    slidev: {
      icons: { customCollections: bundledIcons },
      unocss: {
        inspector: false,
        configResolved({ presets }) {
          const icons = presets.find((preset) => preset.name === '@unocss/preset-icons');
          Object.assign(icons.options.collections, bundledIcons);
        },
      },
      markdown: { markdownSetup: restrictSlideMarkdown },
    },
    resolve: { alias: { 'floating-vue': resolve(dirname(lookup.resolve('floating-vue')), '..') } },
    server: {
      host: '127.0.0.1',
      middlewareMode: true,
      fs: { allow: [fontRoot] },
      ws: { server: upgrades, clientPort: 0 },
    },
  },
  {
    async loadData(loadedSource) {
      const loaded = await parser.load(options, entry, loadedSource, 'dev');
      const themeMeta = options.data.themeMeta;
      return {
        ...loaded,
        features: { ...loaded.features, katex: true },
        themeMeta,
        config: parser.resolveConfig(loaded.headmatter, themeMeta, entry),
      };
    },
  },
);
const initial = await gate.check(vite);
process.send({ type: 'ok-slidev-checked/1', ...initial });
if (initial.refusal === null) {
  await new Promise((ready, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', ready);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Compiler listener unavailable');
  process.send({ type: 'ok-slidev-listening/1', port: address.port });
}
let closing;
const close = () => {
  closing ??= (async () => {
    server.closeAllConnections();
    await vite.close();
    await new Promise((done) => server.close(done));
    process.disconnect?.();
  })();
  return closing;
};
process.on('SIGTERM', () => {
  void close();
});
process.on('SIGINT', () => {
  void close();
});

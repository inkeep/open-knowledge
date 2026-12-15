import { SHELL_BUNDLE_PREFIXES } from '@inkeep/openknowledge-server';
import sirv from 'sirv';
import type { Connect } from 'vite';

export type AssetRouting =
  | { readonly kind: 'dev-server' }
  | { readonly kind: 'prebuilt'; readonly bundleDir: string };

const PUBLIC_DIR_FILES: ReadonlySet<string> = new Set([
  '/favicon.svg',
  '/manifest.webmanifest',
  '/app-icon-192.png',
  '/app-icon-512.png',
  '/app-icon-maskable-512.png',
]);

function servedByViteDevServer(url: string): boolean {
  const path = url.split('?')[0] ?? '';
  const queryStart = url.indexOf('?');
  const query = queryStart >= 0 ? url.slice(queryStart) : '';
  const params = query ? new URLSearchParams(query) : null;
  return (
    path.startsWith('/@vite/') ||
    path.startsWith('/@fs/') ||
    path.startsWith('/@id/') ||
    path === '/@react-refresh' ||
    path.startsWith('/node_modules/') ||
    path.startsWith('/src/') ||
    PUBLIC_DIR_FILES.has(path) ||
    path === '/assets/preview-frame.html' ||
    params?.has('import') === true ||
    params?.has('html-proxy') === true
  );
}

export function routeAssets(
  routing: AssetRouting,
  assetMiddleware: Connect.NextHandleFunction,
): Connect.NextHandleFunction {
  if (routing.kind === 'dev-server') {
    return (req, res, next) =>
      servedByViteDevServer(req.url ?? '') ? next() : assetMiddleware(req, res, next);
  }
  const bundle = sirv(routing.bundleDir, { dev: true, etag: true });
  return (req, res, next) => {
    const path = req.url?.split('?')[0] ?? '';
    if (PUBLIC_DIR_FILES.has(path)) return next();
    if (!SHELL_BUNDLE_PREFIXES.some((prefix) => path.startsWith(prefix))) {
      return assetMiddleware(req, res, next);
    }
    bundle(req, res, () =>
      assetMiddleware(req, res, () => {
        res.statusCode = 404;
        res.end();
      }),
    );
  };
}

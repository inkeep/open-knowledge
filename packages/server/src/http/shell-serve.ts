import { isUnderCloudPagesPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import sirv, { type RequestHandler } from 'sirv';
import { createShellHeaderSetter } from './shell-csp.ts';

export function createShellServeMiddleware(
  distDir: string,
  options?: { single?: boolean },
): RequestHandler {
  const shared = {
    gzip: true,
    etag: true,
    dev: true,
    setHeaders: createShellHeaderSetter(distDir),
  };
  const single = options?.single ?? true;
  const serve = sirv(distDir, { ...shared, single });
  if (!single) return serve;
  const pages = sirv(distDir, { ...shared, single: true, ignores: false });
  return (req, res, next) => (isUnderCloudPagesPath(req.url ?? '') ? pages : serve)(req, res, next);
}

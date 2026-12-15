import { createReadStream, type Stats } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { APP_SHELL_ORIGIN, isAppShellAddress } from '@inkeep/openknowledge-core';
import { assetContentTypeForExt } from '@inkeep/openknowledge-core/asset-type';
import { isUnderCloudPagesPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { createAppShellPolicies } from '@inkeep/openknowledge-core/server';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { getLogger } from './desktop-logger.ts';

export const APP_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
} as const;

const MAIN_PAGE_PATH = '/index.html';

const MAX_REMEMBERED_REFUSALS = 256;

const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['html', 'htm']);

const PATHS_WITHOUT_MAIN_PAGE = ['/api', '/v1'];

export interface AppSchemeRequest {
  readonly url: string;
  readonly method: string;
  readonly initiatorOrigin?: string;
}

export type AppSchemeHandler = (request: AppSchemeRequest) => Promise<Response>;

interface BundleFile {
  readonly file: string;
  readonly stats: Stats;
}

function decodedPath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function getsMainPage(request: AppSchemeRequest, pathname: string): boolean {
  if (request.method !== 'GET') return false;
  if (PATHS_WITHOUT_MAIN_PAGE.some((path) => pathname === path || pathname.startsWith(`${path}/`)))
    return false;
  return isUnderCloudPagesPath(pathname) || extensionOf(pathname) === '';
}

function isHtmlDocument(file: string): boolean {
  return HTML_EXTENSIONS.has(extensionOf(basename(file)));
}

function isAdmittedHtmlRequester(initiatorOrigin: string | undefined): boolean {
  return initiatorOrigin === undefined || initiatorOrigin === APP_SHELL_ORIGIN;
}

function contentTypeOf(file: string): string {
  const type = assetContentTypeForExt(extensionOf(basename(file))) ?? 'application/octet-stream';
  return type === 'text/html' ? 'text/html; charset=utf-8' : type;
}

function notFound(): Response {
  return new Response(null, { status: 404 });
}

export function createAppSchemeHandler(bundleRoot: string): AppSchemeHandler {
  const root = resolve(bundleRoot);
  const policyFor = createAppShellPolicies(root);
  const log = getLogger('app-scheme');
  const refusedRequesters = new Set<string | undefined>();

  function refusePage(initiatorOrigin: string | undefined): Response {
    if (!refusedRequesters.has(initiatorOrigin)) {
      if (refusedRequesters.size >= MAX_REMEMBERED_REFUSALS) refusedRequesters.clear();
      refusedRequesters.add(initiatorOrigin);
      log.warn({ initiatorOrigin }, 'refused an app page to a requester outside the app');
    }
    return Response.error();
  }

  async function bundleFile(path: string | null): Promise<BundleFile | null> {
    if (path === null) return null;
    const file = resolve(root, `.${path.toLowerCase() === MAIN_PAGE_PATH ? MAIN_PAGE_PATH : path}`);
    if (!file.startsWith(root + sep)) return null;
    const stats = await stat(file).catch(() => null);
    return stats?.isFile() === true ? { file, stats } : null;
  }

  function answer(request: AppSchemeRequest, served: BundleFile): Response {
    const headers = new Headers({
      'Content-Type': contentTypeOf(served.file),
      'Content-Length': String(served.stats.size),
    });
    if (isHtmlDocument(served.file)) {
      if (!isAdmittedHtmlRequester(request.initiatorOrigin))
        return refusePage(request.initiatorOrigin);
      const policy = policyFor(served.file);
      if (policy !== undefined) headers.set('Content-Security-Policy', policy);
    }
    const body = Readable.toWeb(createReadStream(served.file)) as ReadableStream<Uint8Array>;
    return new Response(body, { status: 200, headers });
  }

  return async (request) => {
    if (!isAppShellAddress(request.url)) return notFound();
    const { pathname } = new URL(request.url);
    const served =
      (await bundleFile(decodedPath(pathname))) ??
      (getsMainPage(request, pathname) ? await bundleFile(MAIN_PAGE_PATH) : null);
    return served === null ? notFound() : answer(request, served);
  };
}

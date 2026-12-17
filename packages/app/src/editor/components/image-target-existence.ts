import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api';
import { parseSrcset, toDesktopAssetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import {
  extractAssetPathExtension,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { useFileAccess } from '@/cloud-web/file-access';
import { useAssetLinkAwaitingListing } from '@/lib/arriving-asset-links';
import { useLocalRenderFile } from '@/lib/local-render';
import { useOptionalPageList } from '../../components/PageListContext';
import { isResolvedAssetHref } from '../extensions/link-resolution';
import { isAuthoritativeListing, listedFileTargets } from '../listed-file-targets';

export type ImageTargetExistence = 'exists' | 'missing' | 'unknown';

export function classifyImageTargetExistence(
  src: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string> | undefined,
  filePaths: ReadonlySet<string> | undefined,
  arriving = false,
): ImageTargetExistence {
  const brainRelPath = resolveAssetBrainPath(src, sourceDocumentPath, { literal: false });
  if (brainRelPath === null) return 'unknown';
  if (assetPaths === undefined && filePaths === undefined) return 'unknown';
  if (isResolvedAssetHref(src, sourceDocumentPath, assetPaths, filePaths, { literal: false }))
    return 'exists';
  return arriving ? 'unknown' : 'missing';
}

export function loneFileImageSelection(
  origin: string,
  src: string | undefined,
  srcset: string | undefined,
) {
  const sources = [src, ...parseSrcset(srcset ?? '').map((candidate) => candidate.url)];
  const declaredPaths = new Map<string, string>();
  let hasNestedSource = false;
  for (const source of sources) {
    if (!source?.startsWith('/')) continue;
    const brainPath = resolveAssetBrainPath(source, '', { literal: false });
    const url = URL.parse(toDesktopAssetHref(source), origin);
    if (
      brainPath === null ||
      url?.origin !== origin ||
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/v1/')
    )
      continue;
    const nested = brainPath.includes('/');
    if (nested !== url.pathname.slice(1).includes('/')) continue;
    if (nested) hasNestedSource = true;
    else if (!ASSET_EXTENSIONS.has(extractAssetPathExtension(brainPath) ?? '')) continue;
    declaredPaths.set(url.pathname, brainPath);
  }
  if (!hasNestedSource) return undefined;

  return (selectedSrc: string) => {
    const url = URL.parse(selectedSrc);
    if (url?.origin !== origin) return undefined;
    const path = declaredPaths.get(url.pathname);
    if (path === undefined) return undefined;
    return { path, checkMissing: (signal: AbortSignal) => checkMissing(url, signal) };
  };
}

async function checkMissing(url: URL, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(PUBLIC_API_CLIENT_TIMEOUT_MS)]),
    });
    void response.body?.cancel().catch(() => {});
    return response.status === 404;
  } catch {
    return false;
  }
}

export function useImageTargetExistence(src: string | undefined): ImageTargetExistence {
  const access = useFileAccess();
  const pageList = useOptionalPageList();
  const path =
    src === undefined || src === '' ? null : resolveAssetBrainPath(src, '', { literal: false });
  const awaitingListing = useAssetLinkAwaitingListing(path);
  const localFile = useLocalRenderFile(path);
  if (src === undefined || src === '') return 'missing';
  if (access !== null) return 'unknown';
  if (localFile !== undefined) return 'exists';
  if (pageList === null || !isAuthoritativeListing(pageList)) return 'unknown';
  return classifyImageTargetExistence(
    src,
    '',
    pageList.assetPaths,
    listedFileTargets(pageList),
    awaitingListing,
  );
}

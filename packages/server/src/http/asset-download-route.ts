import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  fitsRequestedDownloadName,
  requestedDownloadName,
} from '@inkeep/openknowledge-core/asset-type';
import {
  CONNECTION_TYPE_HEADER,
  refusesConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  ASSET_DISPOSITION_PARAM,
  ASSET_DOWNLOAD_NAME_PARAM,
} from '@inkeep/openknowledge-core/constants/asset-links';
import {
  type AssetDownloadRoute,
  assetDownloadPath,
  assetDownloadRoute,
  brainApiMountOf,
} from '@inkeep/openknowledge-core/public-api/brain-routes';
import { namedContentDisposition } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { BRAIN_NOT_FOUND_MESSAGE } from '../public-api/brain-ownership.ts';
import { publicApiErrorEnvelope } from '../public-api/handler.ts';
import { UNKNOWN_TYPE, UNKNOWN_TYPE_DETAIL } from '../public-api/request-agent-fields.ts';
import { assetDispositionHeader } from '../services/asset-classification.ts';
import { stampApiRoute } from './api-boundary.ts';
import {
  type AssetContentDisposition,
  type AssetRouteDeps,
  answerAssetServeError,
  serveAssetAtPath,
} from './asset-route.ts';
import { errorResponse } from './error-response.ts';
import { parseQuery } from './handler-utils.ts';

export const ASSET_DOWNLOAD_HANDLER = 'asset-download';

export const ASSET_DOWNLOAD_ALLOW = 'GET, HEAD';

export interface LocalAssetDownload {
  readonly brainId: string;
  readonly route: AssetDownloadRoute;
}

export function localAssetDownloadOf(pathname: string): LocalAssetDownload | undefined {
  const mount = brainApiMountOf(pathname);
  const route = assetDownloadRoute('GET', pathname);
  return mount?.by !== 'brain' || route === undefined
    ? undefined
    : { brainId: mount.brainId, route };
}

export interface AssetDownloadRouteDeps extends AssetRouteDeps {
  readonly ownsBrain: (brainId: string) => boolean;
  readonly assetPathFor: (assetId: string) => string | undefined;
}

function downloadDisposition(params: URLSearchParams): AssetContentDisposition | undefined {
  if (params.get(ASSET_DISPOSITION_PARAM) !== 'attachment') return undefined;
  const requested = params.get(ASSET_DOWNLOAD_NAME_PARAM);
  return (asset) => {
    const storedName = asset.relativePath.slice(asset.relativePath.lastIndexOf('/') + 1);
    const named = requestedDownloadName(requested, storedName);
    return named === undefined || !fitsRequestedDownloadName(named)
      ? assetDispositionHeader('attachment', asset.relativePath)
      : namedContentDisposition('attachment', named);
  };
}

function refuseForeignBrain(res: ServerResponse): void {
  const refusal = publicApiErrorEnvelope(
    'NOT_FOUND',
    BRAIN_NOT_FOUND_MESSAGE,
    { defined: true },
    { resource: 'brain' },
  );
  res.writeHead(refusal.status, refusal.headers);
  res.end(refusal.body);
}

export function createAssetDownloadHandler(
  deps: AssetDownloadRouteDeps,
): (req: IncomingMessage, res: ServerResponse, download: LocalAssetDownload) => Promise<void> {
  return async (req, res, download) => {
    stampApiRoute(req, res, assetDownloadPath(download.route.form));
    const params = parseQuery(req);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      errorResponse(res, 405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
        handler: ASSET_DOWNLOAD_HANDLER,
        extraHeaders: { Allow: ASSET_DOWNLOAD_ALLOW },
      });
      return;
    }
    if (!deps.ownsBrain(download.brainId)) {
      refuseForeignBrain(res);
      return;
    }
    if (refusesConnectionType((name) => req.headers[name]?.toString())) {
      errorResponse(res, 400, 'urn:openknowledge:error:invalid-request', UNKNOWN_TYPE, {
        handler: ASSET_DOWNLOAD_HANDLER,
        detail: UNKNOWN_TYPE_DETAIL,
        extensions: { field: CONNECTION_TYPE_HEADER },
      });
      return;
    }
    const { route } = download;
    if (route.form === 'version') {
      answerAssetServeError(res, 'not-found', ASSET_DOWNLOAD_HANDLER);
      return;
    }
    const path = route.form === 'path' ? params.get('path') : deps.assetPathFor(route.assetId);
    if (path === undefined) {
      answerAssetServeError(res, 'not-found', ASSET_DOWNLOAD_HANDLER);
      return;
    }
    const contentDisposition = downloadDisposition(params);
    await serveAssetAtPath(req, res, deps, {
      path,
      handler: ASSET_DOWNLOAD_HANDLER,
      ...(contentDisposition === undefined ? {} : { contentDisposition }),
    });
  };
}

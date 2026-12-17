import type { IncomingMessage, ServerResponse } from 'node:http';
import { ERROR_NAMES } from '@inkeep/openknowledge-core/public-api/errors/names';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import {
  type AssetByteSource,
  type AssetServeOutcome,
  serveAssetBytes,
} from '../asset-serve-layer.ts';
import { isContentScopeRefusal } from '../content-scope-refusal.ts';
import { errnoCodeOf } from '../fs-errno.ts';
import { isClientPathErrno } from '../fs-safety.ts';
import type { PinoLogger } from '../logger.ts';
import { assetDispositionHeader } from '../services/asset-classification.ts';
import type { AssetService } from '../services/assets.ts';
import { errorResponse } from './error-response.ts';

export interface AssetRouteDeps {
  assetService: AssetService;
  getSource: () => AssetByteSource;
  log: PinoLogger;
}

export type ServableAsset = Extract<
  ReturnType<AssetService['resolveServableAsset']>,
  { ok: true }
>['asset'];

export type AssetContentDisposition = (asset: ServableAsset) => string;

const ASSET_SERVE_ERRORS = {
  'not-found': [404, 'urn:openknowledge:error:asset-not-found', 'Asset not found.'],
  'precondition-failed': [
    412,
    'urn:openknowledge:error:precondition-failed',
    ERROR_NAMES['precondition-failed'],
  ],
  'out-of-scope': [
    403,
    'urn:openknowledge:error:path-escape',
    'Path is outside this server’s content scope.',
  ],
  'storage-error': [500, 'urn:openknowledge:error:internal', 'Internal server error.'],
} as const;

type AssetServeError = keyof typeof ASSET_SERVE_ERRORS;

type UnresolvedReason = Extract<
  ReturnType<AssetService['resolveServableAsset']>,
  { ok: false }
>['reason'];

const UNRESOLVED_ANSWERS: Readonly<Record<UnresolvedReason, AssetServeError>> = {
  'missing-path': 'not-found',
  'not-found': 'not-found',
  'invalid-path': 'not-found',
};

const REFUSED_READ_ANSWERS: Readonly<
  Record<Extract<AssetServeOutcome, { ok: false }>['reason'], AssetServeError>
> = {
  'invalid-path': 'not-found',
  'not-found': 'not-found',
  'storage-error': 'storage-error',
};

export function answerAssetServeError(
  res: ServerResponse,
  reason: AssetServeError,
  handler: string,
  explained: { readonly cause?: unknown; readonly detail?: string } = {},
): void {
  const [status, type, title] = ASSET_SERVE_ERRORS[reason];
  errorResponse(res, status, type, title, { handler, ...explained });
}

function isOrdinaryMiss(cause: unknown): boolean {
  return (
    errnoCodeOf(cause) === 'ENOENT' || errnoCodeOf(cause) === 'ELOOP' || isClientPathErrno(cause)
  );
}

const storedDisposition: AssetContentDisposition = (asset) =>
  assetDispositionHeader(asset.disposition, asset.relativePath);

export async function serveAssetAtPath(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AssetRouteDeps,
  served: {
    readonly path: string | null;
    readonly handler: string;
    readonly contentDisposition?: AssetContentDisposition;
  },
): Promise<void> {
  const { assetService, getSource, log } = deps;
  const { handler } = served;
  try {
    const resolution = assetService.resolveServableAsset(served.path);
    if (!resolution.ok) {
      if (isContentScopeRefusal(resolution.cause)) {
        answerAssetServeError(res, 'out-of-scope', handler, {
          detail: resolution.cause.message,
        });
        return;
      }
      if (resolution.cause !== undefined && !isOrdinaryMiss(resolution.cause)) {
        answerAssetServeError(res, 'storage-error', handler, { cause: resolution.cause });
        return;
      }
      answerAssetServeError(res, UNRESOLVED_ANSWERS[resolution.reason], handler);
      return;
    }
    if (!ifMatchSatisfied(req.headers['if-match'] ?? null, undefined, true)) {
      answerAssetServeError(res, 'precondition-failed', handler);
      return;
    }
    const { asset } = resolution;
    const outcome = await serveAssetBytes({
      req,
      res,
      source: getSource(),
      path: asset.relativePath,
      headers: {
        'Content-Type': asset.contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': (served.contentDisposition ?? storedDisposition)(asset),
        'Cache-Control': 'no-store',
        ...(asset.csp !== null ? { 'Content-Security-Policy': asset.csp } : {}),
      },
      handler,
      log,
    });
    if (!outcome.ok) answerAssetServeError(res, REFUSED_READ_ANSWERS[outcome.reason], handler);
  } catch (e) {
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
      handler,
      cause: e,
    });
  }
}

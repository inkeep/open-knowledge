import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProblemType } from '@inkeep/openknowledge-core';
import { type ErrorAnswer, errorAnswer } from '@inkeep/openknowledge-core/public-api/error-answer';
import { ERROR_NAMES } from '@inkeep/openknowledge-core/public-api/errors/names';
import { ifMatchSatisfied } from '../asset-conditional.ts';
import {
  type AssetByteSource,
  type AssetServeOutcome,
  serveAssetBytes,
} from '../asset-serve-layer.ts';
import {
  isContentScopeRefusal,
  isLinkEscape,
  SYMLINK_ESCAPE_REFUSAL,
} from '../content-scope-refusal.ts';
import { errnoCodeOf } from '../fs-errno.ts';
import { isClientPathErrno } from '../fs-safety.ts';
import type { PinoLogger } from '../logger.ts';
import { assetDispositionHeader } from '../services/asset-classification.ts';
import type { AssetService } from '../services/assets.ts';
import { writeErrorAnswer } from './error-answer-writer.ts';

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

interface AssetServeAnswer {
  readonly type: ProblemType;
  readonly title: string;
  readonly answer: (detail: string | undefined) => ErrorAnswer;
}

function withDetail(title: string, detail: string | undefined): string {
  return detail === undefined ? title : `${title} ${detail}`;
}

const ASSET_SERVE_ERRORS = {
  'not-found': {
    type: 'urn:openknowledge:error:asset-not-found',
    title: 'Asset not found.',
    answer: (detail) =>
      errorAnswer('NOT_FOUND', {
        data: { type: 'asset-not-found', resource: 'asset' },
        message: withDetail('Asset not found.', detail),
      }),
  },
  'precondition-failed': {
    type: 'urn:openknowledge:error:precondition-failed',
    title: ERROR_NAMES['precondition-failed'],
    answer: (detail) =>
      errorAnswer('PRECONDITION_FAILED', {
        data: { type: 'precondition-failed' },
        message: withDetail(ERROR_NAMES['precondition-failed'], detail),
      }),
  },
  'out-of-scope': {
    type: 'urn:openknowledge:error:path-escape',
    title: 'Path is outside this server’s content scope.',
    answer: (detail) =>
      errorAnswer('OUTSIDE_BRAIN', {
        message: withDetail('Path is outside this server’s content scope.', detail),
      }),
  },
  'link-escape': {
    type: 'urn:openknowledge:error:path-escape',
    title: SYMLINK_ESCAPE_REFUSAL,
    answer: () =>
      errorAnswer('BAD_REQUEST', {
        data: { type: 'path-escape' },
        message: SYMLINK_ESCAPE_REFUSAL,
      }),
  },
  'storage-error': {
    type: 'urn:openknowledge:error:internal',
    title: 'Internal server error.',
    answer: (detail) =>
      errorAnswer('INTERNAL_SERVER_ERROR', {
        data: { type: 'internal' },
        message: withDetail('Internal server error.', detail),
      }),
  },
} as const satisfies Readonly<Record<string, AssetServeAnswer>>;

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
  const { type, title, answer } = ASSET_SERVE_ERRORS[reason];
  writeErrorAnswer(res, answer(explained.detail), { handler, type, title, ...explained });
}

function faultOf(cause: unknown): AssetServeError {
  return isLinkEscape(cause) ? 'link-escape' : 'storage-error';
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
        answerAssetServeError(res, faultOf(resolution.cause), handler, {
          cause: resolution.cause,
        });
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
    if (isContentScopeRefusal(e)) {
      answerAssetServeError(res, 'out-of-scope', handler, { detail: e.message });
      return;
    }
    answerAssetServeError(res, faultOf(e), handler, { cause: e });
  }
}

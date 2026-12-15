import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import {
  ASSET_PRESENTATION_HEADERS,
  type AssetServeFilter,
  type SirvLikeMiddleware,
} from './asset-serve-middleware.ts';
import {
  type AssetServeHeaders,
  decideRangeRequest,
  planAssetServe,
  type RangeDecision,
} from './asset-serve-plan.ts';
import { normalizeFsPath } from './fs-traced.ts';
import { errorResponse } from './http/error-response.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger, type PinoLogger } from './logger.ts';
import type { AssetGetRefusal, AssetStore } from './storage/providers.ts';
import { getTracer } from './telemetry.ts';
import { fromWebReadable } from './web-stream.ts';

export type AssetByteSource = Pick<AssetStore, 'head' | 'get'>;

export interface AssetServeRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly source: AssetByteSource;
  readonly path: string;
  readonly contentFilter?: AssetServeFilter;
  readonly headers?: Readonly<Record<string, string>>;
  readonly handler?: string;
  readonly log?: PinoLogger;
}

export type AssetServeOutcome =
  | { readonly ok: true; readonly status: 200 | 206 | 416 }
  | { readonly ok: false; readonly reason: AssetGetRefusal };

async function cancelQuietly(stream: ReadableStream<Uint8Array>, log: PinoLogger): Promise<void> {
  try {
    await stream.cancel();
  } catch (err) {
    log.warn(
      { event: 'asset.serve.stream-cancel-failed', err },
      '[asset-serve] releasing an unused asset stream failed',
    );
  }
}

function classifyTransferFailure(err: unknown): 'connection_closed' | 'stream_failure' {
  const code = errnoCode(err);
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE'
    ? 'connection_closed'
    : 'stream_failure';
}

async function resolveRequestedRange(
  req: IncomingMessage,
  source: AssetByteSource,
  path: string,
): Promise<RangeDecision> {
  const rangeHeader = req.headers.range;
  if (rangeHeader === undefined) return { kind: 'ignore' };
  const meta = await source.head(path);
  if (meta === null) return { kind: 'ignore' };
  const ifRange = req.headers['if-range'];
  return decideRangeRequest({
    rangeHeader,
    ifRangeHeader: Array.isArray(ifRange) ? ifRange.join(', ') : ifRange,
    byteLength: meta.byteLength,
  });
}

function headersAlreadyOnResponse(res: ServerResponse): Record<string, string> {
  const present: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (typeof value === 'string' || typeof value === 'number') present[name] = String(value);
  }
  return present;
}

function writePlannedHeaders(res: ServerResponse, headers: AssetServeHeaders): void {
  for (const [name, value] of Object.entries(headers)) {
    if (res.getHeader(name) !== value) res.setHeader(name, value);
  }
}

export async function serveAssetBytes(request: AssetServeRequest): Promise<AssetServeOutcome> {
  const { req, res, source, path } = request;
  const log = request.log ?? getLogger('asset-serve');

  const requested = await resolveRequestedRange(req, source, path);
  const got = await source.get(
    path,
    requested.kind === 'satisfiable' ? { range: requested.range } : undefined,
  );
  if (!got.ok) return { ok: false, reason: got.reason };

  if (request.contentFilter?.isPathIgnored(got.path) === true) {
    await cancelQuietly(got.stream, log);
    return { ok: false, reason: 'not-found' };
  }

  const plan = planAssetServe({
    method: req.method,
    requested,
    byteLength: got.byteLength,
    mtimeMs: got.mtimeMs,
    path,
    callerHeaders: { ...headersAlreadyOnResponse(res), ...request.headers },
  });
  writePlannedHeaders(res, plan.headers);

  if (plan.kind === 'unsatisfiable') {
    await cancelQuietly(got.stream, log);
    res.writeHead(416);
    res.end();
    return { ok: true, status: 416 };
  }

  const status = plan.status;
  res.writeHead(status);

  if (!plan.sendBody) {
    await cancelQuietly(got.stream, log);
    res.end();
    return { ok: true, status };
  }

  try {
    await pipeline(fromWebReadable(got.stream), res);
  } catch (transferError) {
    const active = trace.getActiveSpan();
    const useActive = active?.isRecording() === true;
    const span = useActive
      ? active
      : getTracer().startSpan('asset.transfer', undefined, ROOT_CONTEXT);
    try {
      context.with(trace.setSpan(context.active(), span), () => {
        span.setAttribute(ATTR_ERROR_TYPE, classifyTransferFailure(transferError));
        span.recordException(
          transferError instanceof Error ? transferError : String(transferError),
        );
        span.setStatus({ code: SpanStatusCode.ERROR, message: 'Asset transfer incomplete' });
        log.error(
          {
            event: 'api.asset.pipeline-failed',
            handler: request.handler ?? 'asset',
            assetPath: normalizeFsPath(path),
            err: transferError,
          },
          '[asset] pipeline failed mid-stream',
        );
      });
    } finally {
      if (!useActive) span.end();
    }
    if (!res.destroyed) {
      res.destroy(transferError instanceof Error ? transferError : undefined);
    }
  }
  return { ok: true, status };
}

export interface StoreServeMiddlewareOptions {
  readonly contentFilter: AssetServeFilter;
  readonly handler?: string;
  readonly log?: PinoLogger;
}

function requestedRelativePath(req: IncomingMessage): string | null {
  const raw = req.url?.split('?')[0] ?? '';
  try {
    return decodeURIComponent(raw.replace(/^\/+/, ''));
  } catch {
    return null;
  }
}

export function createStoreServeMiddleware(
  source: AssetByteSource,
  options: StoreServeMiddlewareOptions,
): SirvLikeMiddleware {
  const log = options.log ?? getLogger('asset-serve');
  const handler = options.handler ?? 'asset-serve';
  return (req, res, fallback) => {
    const path = requestedRelativePath(req);
    if (path === null || path === '') {
      fallback();
      return;
    }
    serveAssetBytes({ req, res, source, path, contentFilter: options.contentFilter, handler, log })
      .then((outcome) => {
        if (outcome.ok) return;
        if (outcome.reason === 'storage-error') {
          for (const name of ASSET_PRESENTATION_HEADERS) res.removeHeader(name);
          errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
            handler,
          });
          return;
        }
        fallback();
      })
      .catch((err: unknown) => {
        log.error(
          { event: 'asset.serve.unexpected-failure', handler, err },
          '[asset-serve] store serve threw',
        );
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        fallback();
      });
  };
}

import { z } from 'zod';
import { CLOUD_REQUEST_HEADER } from '../cloud-request-headers.ts';
import { CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES } from '../constants/upload.ts';
import { type FirstPartyLabel, firstPartyHeaders } from '../public-api/agent-headers.ts';
import { ClientOutdatedRefusalSchema } from '../public-api/schemas.ts';
import {
  currentUploadProblemType,
  earlierUploadAnswerFilledIn,
  type StorageUsage,
  StorageUsageSchema,
  UPLOAD_PROBLEM_TITLES,
  type Upload,
  type UploadChannel,
  type UploadCompleted,
  UploadCompletedSchema,
  type UploadCreateAnswer,
  UploadCreateAnswerSchema,
  type UploadCreateRequest,
  UploadErrorDataSchema,
  type UploadPage,
  UploadPageSchema,
  type UploadPartResponse,
  UploadPartResponseSchema,
  type UploadProblem,
  UploadProblemSchema,
  type UploadProblemType,
  type UploadRefreshed,
  UploadRefreshedSchema,
  UploadSchema,
} from '../schemas/api/uploads.ts';
import { uploadProblemOfAnswer } from './problem-answer.ts';

const earlierUploadCreateAnswerSchema = z.preprocess(
  earlierUploadAnswerFilledIn,
  UploadCreateAnswerSchema,
);
const earlierUploadSchema = z.preprocess(earlierUploadAnswerFilledIn, UploadSchema);
const earlierUploadPageSchema = z.preprocess(earlierUploadAnswerFilledIn, UploadPageSchema);
const earlierUploadCompletedSchema = z.preprocess(
  earlierUploadAnswerFilledIn,
  UploadCompletedSchema,
);
const earlierUploadRefreshedSchema = z.preprocess(
  earlierUploadAnswerFilledIn,
  UploadRefreshedSchema,
);

export type UploadFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface UploadClientOptions {
  readonly connection: FirstPartyLabel | 'relay';
  readonly fetch: UploadFetch;
  readonly headers?: () => HeadersInit | Promise<HeadersInit>;
  readonly uploadsUrl: () => string;
}

export type UploadCallFailure =
  | {
      readonly kind: 'problem';
      readonly status: number;
      readonly problem: UploadProblem;
      readonly retryAfterMs?: number;
      readonly etag?: string;
    }
  | {
      readonly kind: 'unexpected';
      readonly status: number;
      readonly body: string;
      readonly retryAfterMs?: number;
      readonly clientOutdated?: { readonly minAppVersion: string; readonly appVersion: string };
    }
  | { readonly kind: 'unserved' }
  | { readonly kind: 'network'; readonly error: unknown };

export type UploadCallResult<T> =
  | { readonly ok: true; readonly status: number; readonly value: T }
  | ({ readonly ok: false } & UploadCallFailure);

interface CallOptions {
  readonly signal?: AbortSignal;
}

export interface UploadCreateOptions extends CallOptions {
  readonly idempotencyKey?: string;
  readonly channel?: UploadChannel;
  readonly requestId?: string;
  readonly agentHold?: boolean;
  readonly partSha256?: readonly string[];
}

export interface UploadPartOptions extends CallOptions {
  readonly sha256: string;
}

export interface UploadEndOptions extends CallOptions {
  readonly keepalive?: boolean;
}

export interface UploadDeleteOptions extends CallOptions {
  readonly keepalive?: boolean;
}

export interface UploadClient {
  create(
    request: UploadCreateRequest,
    options?: UploadCreateOptions,
  ): Promise<UploadCallResult<UploadCreateAnswer>>;
  putPart(
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array<ArrayBuffer>,
    options: UploadPartOptions,
  ): Promise<UploadCallResult<UploadPartResponse>>;
  get(uploadId: string, options?: CallOptions): Promise<UploadCallResult<Upload>>;
  complete(uploadId: string, options?: CallOptions): Promise<UploadCallResult<UploadCompleted>>;
  end(uploadId: string, options?: UploadEndOptions): Promise<UploadCallResult<Upload>>;
  delete(uploadId: string, options?: UploadDeleteOptions): Promise<UploadCallResult<Upload>>;
  usage(options?: CallOptions): Promise<UploadCallResult<StorageUsage>>;
}

export interface UploadListQuery {
  readonly requestId?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly includeTotalCount?: boolean;
}

function listSearch(query: UploadListQuery): string {
  const search = new URLSearchParams();
  if (query.requestId !== undefined) search.set('requestId', query.requestId);
  if (query.cursor !== undefined) search.set('cursor', query.cursor);
  if (query.limit !== undefined) search.set('limit', String(query.limit));
  if (query.includeTotalCount !== undefined)
    search.set('includeTotalCount', String(query.includeTotalCount));
  const encoded = search.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

interface BrainUploadClient extends UploadClient {
  refresh(uploadId: string, options?: CallOptions): Promise<UploadCallResult<UploadRefreshed>>;
  list(query?: UploadListQuery, options?: CallOptions): Promise<UploadCallResult<UploadPage>>;
}

const PROBLEM_JSON = 'application/problem+json';

export function parseRetryAfterMs(raw: string | null, nowMs: number): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

export function brainUploadsUrl(transportBase: string, brainId: string): string {
  // oxlint-disable-next-line ok/no-hand-written-api-path -- the upload client builds the uploads create URL under a transport base it is handed, outside the typed contract client
  return `${transportBase.replace(/\/+$/, '')}/v1/brains/${encodeURIComponent(brainId)}/uploads`;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function withCurrentProblemType(answer: unknown): unknown {
  if (typeof answer !== 'object' || answer === null || !('type' in answer)) return answer;
  if (typeof answer.type !== 'string') return answer;
  return { ...answer, type: currentUploadProblemType(answer.type) };
}

function problemFailure(
  status: number,
  problem: UploadProblem,
  retryAfterMs: number | undefined,
  etag: string | undefined,
): UploadCallFailure {
  return {
    kind: 'problem',
    status,
    problem,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(etag === undefined ? {} : { etag }),
  };
}

function unexpectedFailure(response: Response, body: string): UploadCallFailure {
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now());
  return {
    kind: 'unexpected',
    status: response.status,
    body: body.slice(0, 2048),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

async function fileTransferFailure(response: Response): Promise<UploadCallFailure> {
  const body = await response.text().catch(() => '');
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.split(';')[0]?.trim() === PROBLEM_JSON) {
    const parsed = UploadProblemSchema.safeParse(withCurrentProblemType(parsedJson(body)));
    if (parsed.success)
      return problemFailure(
        response.status,
        parsed.data,
        parseRetryAfterMs(response.headers.get('retry-after'), Date.now()),
        response.headers.get('etag') ?? undefined,
      );
  }
  return unexpectedFailure(response, body);
}

const PublicApiUploadRefusalSchema = z
  .object({
    code: z.string(),
    message: z.string().optional(),
    data: z.unknown().optional(),
  })
  .loose()
  .transform(({ code, message, data }, context) => {
    const parsed = UploadErrorDataSchema.safeParse(uploadProblemOfAnswer(code, data));
    if (parsed.success) return { message, data: parsed.data };
    context.addIssue({ code: 'custom', message: `${code} is not an upload error` });
    return z.NEVER;
  });

const BRAIN_OPEN_REFUSAL_TYPES = [
  'urn:openknowledge:error:brain-open-failed',
  'urn:openknowledge:error:brain-busy',
] as const satisfies readonly UploadProblemType[];

const PublicApiBrainOpenRefusalSchema = z
  .object({
    message: z.string().optional(),
    data: z
      .object({
        type: z.enum(BRAIN_OPEN_REFUSAL_TYPES),
        retryAfterSeconds: z.number().int().nonnegative().optional(),
      })
      .loose(),
  })
  .loose();

function brainOpenFailure(response: Response, json: unknown): UploadCallFailure | undefined {
  if (response.status !== 503) return undefined;
  const parsed = PublicApiBrainOpenRefusalSchema.safeParse(json);
  if (!parsed.success) return undefined;
  const { type, retryAfterSeconds } = parsed.data.data;
  return problemFailure(
    response.status,
    { type, title: parsed.data.message || UPLOAD_PROBLEM_TITLES[type], status: response.status },
    retryAfterSeconds === undefined
      ? parseRetryAfterMs(response.headers.get('retry-after'), Date.now())
      : retryAfterSeconds * 1000,
    undefined,
  );
}

const PublicApiErrorBodySchema = z.strictObject({
  defined: z.boolean(),
  code: z.string(),
  message: z.string(),
  data: z.unknown().optional(),
});

const PublicApiClientOutdatedSchema = z
  .object({
    defined: z.literal(true),
    code: z.literal('CONFLICT'),
    data: ClientOutdatedRefusalSchema,
  })
  .loose();

export function brainBusyCallFailure(
  status: number,
  retryAfterMs: number | undefined,
): UploadCallFailure {
  return problemFailure(
    status,
    {
      type: 'urn:openknowledge:error:brain-busy',
      title: 'This brain is busy with other requests. Nothing was done.',
      status,
    },
    retryAfterMs,
    undefined,
  );
}

async function publicApiFailure(response: Response): Promise<UploadCallFailure> {
  const body = await response.text().catch(() => '');
  const json = parsedJson(body);
  if (response.status === 409) {
    const outdated = PublicApiClientOutdatedSchema.safeParse(json);
    if (outdated.success)
      return {
        kind: 'unexpected',
        status: response.status,
        body: body.slice(0, 2048),
        clientOutdated: {
          minAppVersion: outdated.data.data.minAppVersion,
          appVersion: outdated.data.data.appVersion,
        },
      };
  }
  const parsed = PublicApiUploadRefusalSchema.safeParse(json);
  if (!parsed.success) {
    const brainOpen = brainOpenFailure(response, json);
    if (brainOpen !== undefined) return brainOpen;
    if (response.status === 404 && !PublicApiErrorBodySchema.safeParse(json).success)
      return { kind: 'unserved' };
    return unexpectedFailure(response, body);
  }
  const { retryAfterSeconds, ...fields } = parsed.data.data;
  return problemFailure(
    response.status,
    { ...fields, title: parsed.data.message || fields.type, status: response.status },
    retryAfterSeconds === undefined
      ? parseRetryAfterMs(response.headers.get('retry-after'), Date.now())
      : retryAfterSeconds * 1000,
    fields.etag,
  );
}

type Settled =
  | { readonly ok: true; readonly status: number; readonly text: string }
  | ({ readonly ok: false } & UploadCallFailure);

type FailureReader = (response: Response) => Promise<UploadCallFailure>;

async function send(call: () => Promise<Response>, failure: FailureReader): Promise<Settled> {
  let response: Response;
  try {
    response = await call();
    if (response.ok) return { ok: true, status: response.status, text: await response.text() };
  } catch (error) {
    return { ok: false, kind: 'network', error };
  }
  return { ok: false, ...(await failure(response)) };
}

async function settle<T>(
  call: () => Promise<Response>,
  schema: z.ZodType<T>,
  failure: FailureReader,
): Promise<UploadCallResult<T>> {
  const sent = await send(call, failure);
  if (!sent.ok) return sent;
  const { status, text } = sent;
  const parsed = schema.safeParse(parsedJson(text));
  return parsed.success
    ? { ok: true, status, value: parsed.data }
    : { ok: false, kind: 'unexpected', status, body: text.slice(0, 2048) };
}

function signalOf(options: CallOptions): { signal?: AbortSignal } {
  return options.signal === undefined ? {} : { signal: options.signal };
}

function createBody(request: UploadCreateRequest, options: UploadCreateOptions) {
  return {
    ...request,
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
  };
}

function withPartDigestsThatFit(
  body: Record<string, unknown>,
  partSha256: readonly string[] | undefined,
): string {
  const undeclared = JSON.stringify(body);
  if (partSha256 === undefined) return undeclared;
  const declared = JSON.stringify({ ...body, descriptors: { partSha256 } });
  return new TextEncoder().encode(declared).byteLength <= CLOUD_UPLOAD_REQUEST_MAX_BODY_BYTES
    ? declared
    : undeclared;
}

type Headed = (extra: Record<string, string>) => Promise<Headers>;

function headed(options: UploadClientOptions): Headed {
  return async (extra) => {
    const merged = new Headers(
      options.connection === 'relay' ? {} : firstPartyHeaders(options.connection),
    );
    for (const [name, value] of new Headers((await options.headers?.()) ?? {}))
      merged.set(name, value);
    for (const [name, value] of Object.entries(extra)) merged.set(name, value);
    return merged;
  };
}

function uploadsResourceUrl(options: UploadClientOptions, uploadId?: string, suffix = ''): string {
  return `${options.uploadsUrl()}${uploadId === undefined ? '' : `/${encodeURIComponent(uploadId)}`}${suffix}`;
}

function byteOperations(options: UploadClientOptions): Pick<UploadClient, 'putPart' | 'usage'> {
  const headers = headed(options);
  return {
    putPart: (uploadId, partNumber, bytes, partOptions) =>
      settle(
        async () =>
          options.fetch(uploadsResourceUrl(options, uploadId, `/parts/${partNumber}`), {
            method: 'PUT',
            headers: await headers({
              'content-type': 'application/octet-stream',
              [CLOUD_REQUEST_HEADER.assetSha256]: partOptions.sha256,
            }),
            body: bytes,
            ...signalOf(partOptions),
          }),
        UploadPartResponseSchema,
        fileTransferFailure,
      ),
    usage: (usageOptions = {}) =>
      settle(
        async () =>
          options.fetch(uploadsResourceUrl(options, undefined, '/usage'), {
            method: 'GET',
            headers: await headers({}),
            ...signalOf(usageOptions),
          }),
        StorageUsageSchema,
        fileTransferFailure,
      ),
  };
}

export function createUploadClient(options: UploadClientOptions): BrainUploadClient {
  const headers = headed(options);
  const url = (uploadId?: string, suffix = '') => uploadsResourceUrl(options, uploadId, suffix);
  return {
    ...byteOperations(options),
    create: (request, createOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(), {
            method: 'POST',
            headers: await headers({ 'content-type': 'application/json' }),
            body: withPartDigestsThatFit(
              {
                ...createBody(request, createOptions),
                ...(createOptions.idempotencyKey === undefined
                  ? {}
                  : { idempotencyKey: createOptions.idempotencyKey }),
                ...(createOptions.agentHold === true ? { agentHold: true } : {}),
              },
              createOptions.partSha256,
            ),
            ...signalOf(createOptions),
          }),
        earlierUploadCreateAnswerSchema,
        publicApiFailure,
      ),
    get: (uploadId, getOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(uploadId), {
            method: 'GET',
            headers: await headers({}),
            ...signalOf(getOptions),
          }),
        earlierUploadSchema,
        publicApiFailure,
      ),
    list: (query = {}, listOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(undefined, listSearch(query)), {
            method: 'GET',
            headers: await headers({}),
            ...signalOf(listOptions),
          }),
        earlierUploadPageSchema,
        publicApiFailure,
      ),
    complete: (uploadId, completeOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(uploadId, '/complete'), {
            method: 'POST',
            headers: await headers({}),
            ...signalOf(completeOptions),
          }),
        earlierUploadCompletedSchema,
        publicApiFailure,
      ),
    end: (uploadId, endOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(uploadId, '/end'), {
            method: 'POST',
            headers: await headers({}),
            ...(endOptions.keepalive === true ? { keepalive: true } : {}),
            ...signalOf(endOptions),
          }),
        earlierUploadSchema,
        publicApiFailure,
      ),
    delete: (uploadId, deleteOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(uploadId), {
            method: 'DELETE',
            headers: await headers({}),
            ...(deleteOptions.keepalive === true ? { keepalive: true } : {}),
            ...signalOf(deleteOptions),
          }),
        earlierUploadSchema,
        publicApiFailure,
      ),
    refresh: (uploadId, refreshOptions = {}) =>
      settle(
        async () =>
          options.fetch(url(uploadId, '/refresh'), {
            method: 'POST',
            headers: await headers({}),
            ...signalOf(refreshOptions),
          }),
        earlierUploadRefreshedSchema,
        publicApiFailure,
      ),
  };
}

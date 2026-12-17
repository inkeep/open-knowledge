import {
  createORPCClient,
  createORPCErrorFromJson,
  MalformedResponseError,
  ResponseError,
} from '@orpc/client';
import { TimeoutLinkPlugin } from '@orpc/client/plugins';
import {
  type AnyContractRouter,
  type ContractRouterClient,
  getProcedureContractOrThrow,
  type InferContractRouterOutputs,
} from '@orpc/contract';
import { RequestValidationLinkPlugin, ResponseValidationLinkPlugin } from '@orpc/contract/plugins';
import { OpenAPILink } from '@orpc/openapi/fetch';
import { CONTROL_PLANE_CLIENT_TIMEOUT_MS } from '../constants/cloud.ts';
import { type FirstPartyLabel, firstPartyHeaders } from './agent-headers.ts';
import { isPublicApiErrorBody } from './answer.ts';
import { isBrainWriteProcedure } from './capacity-notice.ts';
import { WorkspaceRefSchema } from './contract-shared.ts';
import { getPublicApiMeta } from './define.ts';
import { publicApiCallNotSent, recordRefusalRetryAfter, recordThrownFailure } from './errors.ts';
import { type PublicApiValidation, withForwardCompatibleResponses } from './forward-compatible.ts';
import { isLocalContractPermission } from './permission.ts';
import { publicApiAnswerEndsSession } from './session-answer.ts';

export type ContractOutputs<TContract extends AnyContractRouter> =
  InferContractRouterOutputs<TContract>;

export const PUBLIC_API_CLIENT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const JSON_MEDIA_TYPE = /^application\/(?:[\w.-]+\+)?json$/;

const responseContracts = new WeakMap<
  AnyContractRouter,
  Partial<Record<PublicApiValidation, AnyContractRouter>>
>();

function responseContractFor(
  contract: AnyContractRouter,
  validation: PublicApiValidation,
): AnyContractRouter {
  const byValidation = responseContracts.get(contract) ?? {};
  responseContracts.set(contract, byValidation);
  const cached = byValidation[validation];
  if (cached) return cached;
  const built = withForwardCompatibleResponses(contract, validation);
  byValidation[validation] = built;
  return built;
}

export interface PublicApiClientOptions {
  readonly origin: string;
  readonly basePath?: `/${string}`;
  readonly projectWorkspace?: string;
  readonly token?: () => string | undefined | Promise<string | undefined>;
  readonly fetch?: (url: URL | string, init: RequestInit) => Promise<Response>;
  readonly connection: FirstPartyLabel | 'relay';
  readonly headers?: Record<string, string>;
  readonly credentials?: RequestCredentials;
  readonly timeoutMs?: number;
  readonly validation: PublicApiValidation;
}

export class InvalidBrainWorkspaceError extends RangeError {
  override name = 'InvalidBrainWorkspaceError';
}

export function checkedBrainWorkspace(reference: string): string {
  const parsed = WorkspaceRefSchema.safeParse(reference);
  if (parsed.success) return parsed.data;
  throw new InvalidBrainWorkspaceError(
    parsed.error.issues.map((issue) => `workspaceId: ${issue.message}`).join('; '),
  );
}

function workspaceBrainUrl(url: string, base: string, workspace: string | undefined): string {
  if (workspace === undefined) return url;
  const target = new URL(url);
  const prefix = `${base}/v1/brains/`;
  if (!target.pathname.startsWith(prefix)) return url;
  target.pathname = `${base}/v1/workspaces/${encodeURIComponent(workspace)}/brains/${target.pathname.slice(prefix.length)}`;
  return target.href;
}

function defaultTimeoutMs(contract: AnyContractRouter, path: readonly string[]): number {
  const procedure = getProcedureContractOrThrow(contract, path);
  const meta = getPublicApiMeta(procedure);
  if (
    !meta ||
    meta.effect === 'read' ||
    isLocalContractPermission(meta.permission) ||
    isBrainWriteProcedure(procedure)
  )
    return PUBLIC_API_CLIENT_TIMEOUT_MS;
  return CONTROL_PLANE_CLIENT_TIMEOUT_MS;
}

function checkedTimeoutMs(timeoutMs: number): number {
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS) return timeoutMs;
  throw new RangeError(
    `A public API timeout must be more than 0 and at most ${MAX_TIMEOUT_MS} milliseconds.`,
  );
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function transportFailure(error: unknown, signal: AbortSignal | null | undefined): unknown {
  recordThrownFailure(error, signal?.aborted && error === signal.reason ? 'aborted' : 'network');
  return error;
}

function notFromTheApi(response: Response): Error {
  return new MalformedResponseError({
    message: 'The answer did not come from the public API.',
    response: { status: response.status, headers: {}, body: undefined },
  });
}

function refusedNotFromTheApi(response: Response): Error {
  const error = notFromTheApi(response);
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null) recordRefusalRetryAfter(error, retryAfter);
  return error;
}

function mediaType(response: Response): string {
  return response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
}

function jsonSyntaxError(text: string): unknown {
  try {
    JSON.parse(text);
    return undefined;
  } catch (error) {
    return error;
  }
}

async function apiAnswer(
  send: () => Promise<Response>,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  let response: Response;
  let text: string;
  try {
    response = await untilAborted(send(), signal);
  } catch (error) {
    throw transportFailure(error, signal);
  }
  const { status } = response;
  if (status === 304 && !response.redirected) {
    void response.body?.cancel().catch(() => undefined);
    return new Response(null, {
      status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  if (response.redirected || status < 200 || (status >= 300 && status < 400)) {
    void response.body?.cancel().catch(() => undefined);
    throw notFromTheApi(response);
  }
  if (status === 401 && !(await untilAborted(publicApiAnswerEndsSession(response), signal))) {
    void response.body?.cancel().catch(() => undefined);
    throw notFromTheApi(response);
  }
  try {
    text = await untilAborted(response.text(), signal);
  } catch (error) {
    throw transportFailure(error, signal);
  }
  const { statusText } = response;
  if (text === '') {
    const retryAfter = response.headers.get('retry-after');
    return new Response(null, {
      status,
      statusText,
      headers: retryAfter === null ? undefined : { 'retry-after': retryAfter },
    });
  }
  const json = JSON_MEDIA_TYPE.test(mediaType(response));
  if (!json && status < 300) throw notFromTheApi(response);
  const syntaxError = json ? jsonSyntaxError(text) : undefined;
  if (syntaxError !== undefined) {
    if (status >= 300) throw refusedNotFromTheApi(response);
    recordThrownFailure(syntaxError, 'unreadable');
    throw syntaxError;
  }
  return new Response(text, { status, statusText, headers: response.headers });
}

const answersByCall = new WeakMap<object, { retryAfter: string | undefined }>();

export function createContractClient<TContract extends AnyContractRouter>(
  contract: TContract,
  options: PublicApiClientOptions,
): ContractRouterClient<TContract> {
  const timeoutMs =
    options.timeoutMs === undefined ? undefined : checkedTimeoutMs(options.timeoutMs);
  const brainWorkspace =
    options.projectWorkspace === undefined
      ? undefined
      : checkedBrainWorkspace(options.projectWorkspace);
  return createORPCClient(
    new OpenAPILink(contract, {
      origin: options.origin,
      errorResponseBodyDecoder: (body, response, unreadable) =>
        isPublicApiErrorBody(body)
          ? createORPCErrorFromJson(
              { code: body.code, message: body.message, data: body.data, defined: false },
              {
                cause: new ResponseError({
                  response: { status: response.status, headers: response.headers, body },
                }),
              },
            )
          : unreadable(),
      plugins: [
        new RequestValidationLinkPlugin(contract),
        new ResponseValidationLinkPlugin(responseContractFor(contract, options.validation)),
        new TimeoutLinkPlugin({
          timeout: ({ path }) => timeoutMs ?? defaultTimeoutMs(contract, path),
        }),
        {
          name: 'ok-refusal-retry-after',
          init: (linkOptions) => ({
            ...linkOptions,
            interceptors: [
              async ({ next, ...call }) => {
                const answer: { retryAfter: string | undefined } = { retryAfter: undefined };
                const context = { ...call.context };
                answersByCall.set(context, answer);
                try {
                  return await next({ ...call, context });
                } catch (error) {
                  if (answer.retryAfter !== undefined)
                    recordRefusalRetryAfter(error, answer.retryAfter);
                  throw error;
                }
              },
              ...(linkOptions.interceptors ?? []),
            ],
            transportInterceptors: [
              ...(linkOptions.transportInterceptors ?? []),
              async ({ next, context }) => {
                const response = await next();
                const answer = answersByCall.get(context);
                const retryAfter = response.headers['retry-after'];
                if (answer !== undefined)
                  answer.retryAfter = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
                return response;
              },
            ],
          }),
        },
      ],
      url: options.basePath ?? '/',
      headers: async ({ signal }) => {
        const token = await untilAborted((async () => options.token?.())(), signal).catch(
          (error: unknown) => {
            throw publicApiCallNotSent(error);
          },
        );
        return {
          accept: 'application/json',
          ...(options.connection === 'relay' ? {} : firstPartyHeaders(options.connection)),
          ...options.headers,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        };
      },
      fetch: (url, init) => {
        const target = workspaceBrainUrl(
          new Request(url).url,
          options.basePath ?? '',
          brainWorkspace,
        );
        return apiAnswer(
          () =>
            (options.fetch ?? fetch)(target, {
              ...init,
              redirect: 'manual',
              ...(options.credentials ? { credentials: options.credentials } : {}),
            }),
          init.signal,
        );
      },
    }),
  );
}

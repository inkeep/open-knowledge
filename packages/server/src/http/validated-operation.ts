import type { ProblemDetails } from '@inkeep/openknowledge-core/config-api';
import type { z } from 'zod';
import type { ResolvedPrincipalResolution } from '../identity/principal-resolver.ts';
import {
  type ApiRequestContract,
  type JsonBodyLimits,
  type ValidatedApiRequest,
  validateApiRequest,
} from './fetch-request.ts';
import { fetchRequestId } from './fetch-request-id.ts';
import {
  type ApiFailure,
  apiFailure,
  isApiFailure,
  problemResponse,
  validatedJsonResponse,
} from './fetch-response.ts';

export interface ApiProblemEvent<Operation extends string = string> {
  cause?: unknown;
  operation: Operation;
  problem: ProblemDetails;
  request: Request;
  requestId: string;
}

export type ApiAuthorizationResult<Context> =
  | { readonly success: true; readonly value: Context }
  | ApiFailure;

export function reportApiProblem<Operation extends string>(
  observer: ((event: ApiProblemEvent<Operation>) => void) | undefined,
  event: ApiProblemEvent<Operation>,
): void {
  try {
    observer?.(event);
  } catch {}
}

export function createValidatedOperation<
  Operation extends string,
  Contract extends ApiRequestContract,
  Status extends 200 | 201 | 202 | 203 | 206 | 207,
  Context = undefined,
>(options: {
  operation: Operation;
  contract: {
    request: Contract;
    responses: Record<Status, { content: { 'application/json': { schema: z.ZodType } } }>;
  };
  successStatus: Status;
  authorize?: (
    request: Request,
    principal: ResolvedPrincipalResolution | undefined,
  ) => ApiAuthorizationResult<Context> | Promise<ApiAuthorizationResult<Context>>;
  provide: (
    input: ValidatedApiRequest<Contract>,
    request: Request,
    context: Context,
  ) => unknown | Promise<unknown>;
  headers?: HeadersInit | ((value: unknown, request: Request) => HeadersInit);
  errorHeaders?: HeadersInit | ((failure: ApiFailure, request: Request) => HeadersInit);
  bodyLimits?: JsonBodyLimits;
  classifyInvalidRequest?: Parameters<typeof validateApiRequest>[4];
  onProblem?: (event: ApiProblemEvent<Operation>) => void;
}): (
  request: Request,
  params?: Record<string, string>,
  principal?: ResolvedPrincipalResolution,
) => Promise<Response> {
  return async (request, params = {}, principal) => {
    let result: { success: true; response: Response } | ApiFailure;
    try {
      const authorization = options.authorize
        ? await options.authorize(request, principal)
        : { success: true as const, value: undefined as Context };
      if (!authorization.success) {
        result = authorization;
      } else {
        const input = await validateApiRequest(
          options.contract.request,
          request,
          params,
          options.bodyLimits,
          options.classifyInvalidRequest,
        );
        if (!input.success) {
          result = input;
        } else {
          const provided = await options.provide(input.value, request, authorization.value);
          if (isApiFailure(provided)) {
            result = provided;
          } else {
            const headers =
              typeof options.headers === 'function'
                ? options.headers(provided, request)
                : options.headers;
            const output = await validatedJsonResponse(
              options.contract.responses[options.successStatus].content['application/json'].schema,
              provided,
              { status: options.successStatus, headers },
            );
            result = output.success ? output : apiFailure('InternalServerError', output.error);
          }
        }
      }
    } catch (cause) {
      result = apiFailure('InternalServerError', cause);
    }
    if (!result.success && request.body !== null && !request.body.locked) {
      void request.body.cancel().catch(() => {});
    }
    const response = result.success
      ? result.response
      : problemResponse(result.problem.status, result.problem.type, result.problem.title, {
          headers:
            typeof options.errorHeaders === 'function'
              ? options.errorHeaders(result, request)
              : (options.errorHeaders ??
                (typeof options.headers === 'function' ? undefined : options.headers)),
          detail: result.problem.detail,
          requestId: fetchRequestId(request),
          onProblem: (problem, requestId) =>
            reportApiProblem(options.onProblem, {
              cause: result.cause,
              operation: options.operation,
              problem,
              request,
              requestId,
            }),
        });
    return request.method === 'HEAD'
      ? new Response(null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      : response;
  };
}

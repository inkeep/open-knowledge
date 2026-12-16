import { type ProblemDetails, ProblemDetailsSchema } from '@inkeep/openknowledge-core/config-api';
import type { z } from 'zod';
import { closedResponseSchema } from '../public-api/closed-response-schema.ts';
import { isValidRequestId, REQUEST_ID_HEADER } from './fetch-request-id.ts';

export const API_PROBLEMS = {
  InvalidRequest: {
    status: 400,
    type: 'urn:openknowledge:error:invalid-request',
    title: 'Invalid request.',
  },
  Forbidden: {
    status: 403,
    type: 'urn:openknowledge:error:host-not-allowed',
    title: 'Request not allowed.',
    description: 'Ingress admission rejected the host, origin, or loopback address.',
  },
  MethodNotAllowed: {
    status: 405,
    type: 'urn:openknowledge:error:method-not-allowed',
    title: 'Method not allowed.',
  },
  RequestTimeout: {
    status: 408,
    type: 'urn:openknowledge:error:api-timeout',
    title: 'Request body read timed out.',
  },
  PayloadTooLarge: {
    status: 413,
    type: 'urn:openknowledge:error:payload-too-large',
    title: 'Payload too large.',
  },
  UnsupportedMediaType: {
    status: 415,
    type: 'urn:openknowledge:error:unsupported-media-type',
    title: 'Request body must be JSON.',
  },
  InternalServerError: {
    status: 500,
    type: 'urn:openknowledge:error:internal',
    title: 'Internal server error.',
  },
} as const satisfies Record<
  string,
  Pick<ProblemDetails, 'status' | 'type' | 'title'> & { description?: string }
>;

export function apiProblemRef(name: keyof typeof API_PROBLEMS, head = false): { $ref: string } {
  return { $ref: `#/components/responses/${name}${head ? 'Headers' : ''}` };
}

const API_FAILURE = Symbol('ApiFailure');

export interface ApiFailure {
  readonly [API_FAILURE]: true;
  success: false;
  problem: Pick<ProblemDetails, 'status' | 'type' | 'title' | 'detail'>;
  cause?: unknown;
}

export function apiFailure(
  name: keyof typeof API_PROBLEMS,
  cause?: unknown,
  detail?: string,
): ApiFailure {
  const { status, type, title } = API_PROBLEMS[name];
  return { [API_FAILURE]: true, success: false, problem: { status, type, title, detail }, cause };
}

export function isApiFailure(value: unknown): value is ApiFailure {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<ApiFailure>;
  return candidate[API_FAILURE] === true;
}

export type ValidatedJsonResponse =
  | { success: true; response: Response }
  | { success: false; error: unknown };

export interface ProblemResponseOptions extends Omit<ResponseInit, 'headers' | 'status'> {
  detail?: string;
  headers?: HeadersInit;
  requestId?: string;
  onProblem?: (problem: ProblemDetails, requestId: string) => void;
}

function responseHeaders(contentType: string, headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  result.set('Content-Type', contentType);
  result.set('X-Content-Type-Options', 'nosniff');
  return result;
}

export function jsonResponseHeaders(headers?: HeadersInit): Headers {
  return responseHeaders('application/json', headers);
}

export async function validatedJsonResponse<T>(
  schema: z.ZodType<T>,
  value: unknown,
  init: ResponseInit = {},
): Promise<ValidatedJsonResponse> {
  const parsed = await closedResponseSchema(schema).safeParseAsync(value);
  if (!parsed.success) return { success: false, error: parsed.error };

  try {
    const body = JSON.stringify(parsed.data);
    if (body === undefined) throw new Error('Response did not serialize to JSON.');
    return {
      success: true,
      response: new Response(body, {
        ...init,
        headers: jsonResponseHeaders(init.headers),
      }),
    };
  } catch (error) {
    return { success: false, error };
  }
}

export function problemResponse(
  status: ProblemDetails['status'],
  type: ProblemDetails['type'],
  title: string,
  options: ProblemResponseOptions = {},
): Response {
  const { detail, headers, onProblem, requestId, ...init } = options;
  const answered = responseHeaders('application/problem+json', headers);
  const carried = answered.get(REQUEST_ID_HEADER);
  const id =
    carried !== null && isValidRequestId(carried) ? carried : (requestId ?? crypto.randomUUID());
  answered.set(REQUEST_ID_HEADER, id);
  const body = ProblemDetailsSchema.parse({ type, title, status, detail });
  onProblem?.(body, id);
  return new Response(JSON.stringify(body), { ...init, status, headers: answered });
}

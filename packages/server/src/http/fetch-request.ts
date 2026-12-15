import type { z } from 'zod';
import { type ApiFailure, apiFailure, apiProblemRef } from './fetch-response.ts';
import { isJsonContentType } from './json-media-type.ts';
import { MAX_BODY_BYTES, REQUEST_BODY_TIMEOUT_MS } from './request-body-policy.ts';

export interface ApiRequestContract {
  params?: z.ZodType;
  query?: z.ZodType;
  headers?: z.ZodType;
  body?: { required?: boolean; content: { 'application/json': { schema: z.ZodType } } };
}

type ParsedSchema<Schema> = Schema extends z.ZodType ? z.output<Schema> : undefined;
export type ValidatedApiRequest<Contract extends ApiRequestContract> = {
  params: ParsedSchema<Contract['params']>;
  query: ParsedSchema<Contract['query']>;
  headers: ParsedSchema<Contract['headers']>;
  body: Contract['body'] extends { content: { 'application/json': { schema: infer Schema } } }
    ? ParsedSchema<Schema> | (Contract['body'] extends { required: true } ? never : undefined)
    : undefined;
};

export interface JsonBodyLimits {
  maxBytes: number;
  timeoutMs: number;
}

type InputResult<T> = { success: true; value: T } | ApiFailure;

type ApiRequestTarget = 'params' | 'query' | 'headers' | 'body';
export type ClassifyInvalidApiRequest = (
  target: ApiRequestTarget,
  value: unknown,
  error: z.ZodError,
) => ApiFailure | undefined;

async function readJsonBody(
  request: Request,
  required: boolean,
  limits: JsonBodyLimits,
): Promise<InputResult<unknown>> {
  if (request.body === null) {
    return required
      ? apiFailure('InvalidRequest', undefined, 'Request body is required.')
      : { success: true, value: undefined };
  }
  const reader = request.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  if (!isJsonContentType(request.headers.get('content-type') ?? undefined)) {
    cancel();
    reader.releaseLock();
    return apiFailure('UnsupportedMediaType');
  }
  if (Number(request.headers.get('content-length')) > limits.maxBytes) {
    cancel();
    reader.releaseLock();
    return apiFailure('PayloadTooLarge');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort = () => {};
  const interrupted = new Promise<ApiFailure>((resolve) => {
    onAbort = () => {
      cancel();
      resolve(
        apiFailure('InvalidRequest', request.signal.reason, 'Request body read was aborted.'),
      );
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();
    timer = setTimeout(() => {
      cancel();
      resolve(apiFailure('RequestTimeout'));
    }, limits.timeoutMs);
  });
  const read = async (): Promise<InputResult<unknown>> => {
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        length += next.value.byteLength;
        if (length > limits.maxBytes) {
          cancel();
          return apiFailure('PayloadTooLarge');
        }
        chunks.push(next.value);
      }
    } catch (cause) {
      return apiFailure('InvalidRequest', cause, 'Request body could not be read.');
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return {
        success: true,
        value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      };
    } catch (cause) {
      return apiFailure('InvalidRequest', cause, 'Request body is not valid JSON.');
    }
  };
  try {
    return await Promise.race([read(), interrupted]);
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', onAbort);
  }
}

export async function validateApiRequest<Contract extends ApiRequestContract>(
  contract: Contract,
  request: Request,
  params: Record<string, string>,
  limits: JsonBodyLimits = { maxBytes: MAX_BODY_BYTES, timeoutMs: REQUEST_BODY_TIMEOUT_MS },
  classifyInvalid?: ClassifyInvalidApiRequest,
): Promise<InputResult<ValidatedApiRequest<Contract>>> {
  if (
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes < 1 ||
    !Number.isSafeInteger(limits.timeoutMs) ||
    limits.timeoutMs < 1 ||
    limits.timeoutMs > 2_147_483_647
  ) {
    throw new Error('Request body limits must be positive safe integers.');
  }
  const query: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of new URL(request.url).searchParams) {
    const previous = query[key];
    if (previous === undefined) query[key] = value;
    else if (Array.isArray(previous)) previous.push(value);
    else query[key] = [previous, value];
  }
  const raw = { params, query, headers: Object.fromEntries(request.headers) };
  const parsed: Record<string, unknown> = {};
  for (const target of ['params', 'query', 'headers'] as const) {
    const schema = contract[target];
    if (schema === undefined) continue;
    const result = await schema.safeParseAsync(raw[target]);
    if (!result.success) {
      const classified = classifyInvalid?.(target, raw[target], result.error);
      if (classified !== undefined) return classified;
      return apiFailure(
        'InvalidRequest',
        result.error,
        `Request ${target} does not match its schema.`,
      );
    }
    parsed[target] = result.data;
  }
  if (contract.body !== undefined && (request.body !== null || contract.body.required === true)) {
    const body = await readJsonBody(request, contract.body.required === true, limits);
    if (!body.success) return body;
    const result = await contract.body.content['application/json'].schema.safeParseAsync(
      body.value,
    );
    if (!result.success) {
      const classified = classifyInvalid?.('body', body.value, result.error);
      if (classified !== undefined) return classified;
      return apiFailure('InvalidRequest', result.error, 'Request body does not match its schema.');
    }
    parsed.body = result.data;
  }
  return { success: true, value: parsed as ValidatedApiRequest<Contract> };
}

export function apiValidationResponses(contract: ApiRequestContract, head = false) {
  return {
    400: apiProblemRef('InvalidRequest', head),
    500: apiProblemRef('InternalServerError', head),
    ...(contract.body === undefined
      ? {}
      : {
          408: apiProblemRef('RequestTimeout', head),
          413: apiProblemRef('PayloadTooLarge', head),
          415: apiProblemRef('UnsupportedMediaType', head),
        }),
  };
}

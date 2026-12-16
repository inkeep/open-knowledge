import { randomUUID } from 'node:crypto';
import { IncomingMessage } from 'node:http';
import type { Http2Bindings, HttpBindings } from '@hono/node-server';
import { isValidRequestId, REQUEST_ID_HEADER } from './fetch-request-id.ts';

export { REQUEST_ID_HEADER };

export function resolveRequestId(req: IncomingMessage): string {
  const raw = req.headers[REQUEST_ID_HEADER];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (candidate !== undefined && isValidRequestId(candidate)) return candidate;
  return randomUUID();
}

const requestIds = new WeakMap<IncomingMessage, string>();

export function rememberRequestId(req: IncomingMessage, id: string): void {
  requestIds.set(req, id);
}

export function getRequestId(req: IncomingMessage): string | undefined {
  return requestIds.get(req);
}

export function withForwardedRequestId<Answer>(
  fetch: (request: Request, env: HttpBindings | Http2Bindings) => Answer,
): (request: Request, env: HttpBindings | Http2Bindings) => Answer {
  return (request, env) => {
    const requestId =
      env.incoming instanceof IncomingMessage ? getRequestId(env.incoming) : undefined;
    if (requestId !== undefined) request.headers.set(REQUEST_ID_HEADER, requestId);
    return fetch(request, env);
  };
}

export function stampedRequestId(req: IncomingMessage): string {
  const known = getRequestId(req);
  if (known !== undefined) return known;
  const id = resolveRequestId(req);
  rememberRequestId(req, id);
  return id;
}

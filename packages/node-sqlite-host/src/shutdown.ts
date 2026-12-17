import type { Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { brainPublicApiRoute } from '@inkeep/openknowledge-core';
import { GUARD_REFUSALS } from '@inkeep/openknowledge-core/public-api';
import { errorAnswer } from '@inkeep/openknowledge-core/public-api/error-answer';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import { stampedRequestId, writeErrorAnswer } from '@inkeep/openknowledge-server';
import {
  fetchRequestId,
  isPublicApiPath,
  REQUEST_ID_HEADER,
} from '@inkeep/openknowledge-server/public-api-boundary';
import type { PublicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';

export const SHUTDOWN_TIMEOUT_MS = 10_000;

type ShutdownAllowance = 'fixed' | 'remaining';

function timedOutMessage(operation: string, timeoutMs: number, allowance: ShutdownAllowance) {
  if (timeoutMs <= 0) return `${operation} had no time left to run; cleanup is still pending.`;
  return allowance === 'remaining'
    ? `${operation} did not finish in the ${timeoutMs}ms it had left; cleanup is still pending.`
    : `${operation} did not finish within ${timeoutMs}ms; cleanup is still pending.`;
}

export class ShutdownTimeoutError extends Error {
  constructor(operation: string, timeoutMs: number, allowance: ShutdownAllowance = 'fixed') {
    super(timedOutMessage(operation, timeoutMs, allowance));
    this.name = 'ShutdownTimeoutError';
  }
}

export async function boundShutdown<T>(
  completion: Promise<T>,
  operation: string,
  timeoutMs = SHUTDOWN_TIMEOUT_MS,
  allowance: ShutdownAllowance = 'fixed',
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      completion,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ShutdownTimeoutError(operation, timeoutMs, allowance)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const quietConnectionClosers = new WeakMap<Server, () => void>();

export function trackHttpConnections(server: Server): void {
  const requestsInFlight = new Map<Socket, number>();
  let closing = false;
  server.on('connection', (socket: Socket) => {
    requestsInFlight.set(socket, 0);
    socket.once('close', () => requestsInFlight.delete(socket));
  });
  server.on('upgrade', (_request, socket: Socket) => {
    requestsInFlight.delete(socket);
  });
  server.on('request', (request, response) => {
    const socket = request.socket;
    const before = requestsInFlight.get(socket);
    if (before === undefined) return;
    requestsInFlight.set(socket, before + 1);
    response.once('close', () => {
      const current = requestsInFlight.get(socket);
      if (current === undefined) return;
      const remaining = current - 1;
      requestsInFlight.set(socket, remaining);
      if (closing && remaining === 0) socket.destroy();
    });
  });
  quietConnectionClosers.set(server, () => {
    closing = true;
    for (const [socket, requests] of requestsInFlight) if (requests === 0) socket.destroy();
  });
}

export async function closeHttpServer(server: Server, timeoutMs: number): Promise<void> {
  if (!server.listening) return;
  if (timeoutMs <= 0) {
    server.close();
    quietConnectionClosers.get(server)?.();
    server.closeAllConnections();
    throw new ShutdownTimeoutError('HTTP listener shutdown', timeoutMs);
  }
  const completion = new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
    quietConnectionClosers.get(server)?.();
  });
  try {
    await boundShutdown(completion, 'HTTP listener shutdown', timeoutMs, 'remaining');
  } catch (error) {
    server.closeAllConnections();
    throw error;
  }
}

export function isBrainApiRead(method: string, path: string): boolean {
  return brainPublicApiRoute(method, path)?.effect === 'read';
}

export function serverStoppingAnswer(requestId: string): PublicApiErrorEnvelope {
  const refusal = GUARD_REFUSALS['server-stopping'];
  return errorAnswer('SERVICE_UNAVAILABLE', {
    data: { type: refusal.problem },
    message: 'The server is shutting down.',
    headers: { [REQUEST_ID_HEADER]: requestId },
    retryAfterSeconds: null,
  });
}

export function answerServerStopping(response: ServerResponse, handler: string): void {
  const answer = serverStoppingAnswer(stampedRequestId(response.req));
  writeErrorAnswer(
    response,
    { ...answer, headers: { ...answer.headers, connection: 'close' } },
    {
      handler,
      type: problemType(GUARD_REFUSALS['server-stopping'].problem),
      title: 'The server is shutting down.',
    },
  );
}

export function brainStoppingResponse(request: Request): Response {
  const path = new URL(request.url).pathname;
  if (!isPublicApiPath(path)) return new Response('Brain is shutting down', { status: 503 });
  const { status, headers, body } = serverStoppingAnswer(fetchRequestId(request));
  return new Response(body, { status, headers });
}

export function isShutdownTimeout(error: unknown): boolean {
  return (
    error instanceof ShutdownTimeoutError ||
    (error instanceof AggregateError && error.errors.some(isShutdownTimeout))
  );
}

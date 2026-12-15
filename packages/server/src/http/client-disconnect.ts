import type { ServerResponse } from 'node:http';

const CLIENT_CLOSED_REQUEST_STATUS = 499;

const SERVER_REQUEST_TIMEOUT_STATUS = 408;

const closeStatus = new WeakMap<ServerResponse, number>();

function closedByRequestTimeout(response: ServerResponse): boolean {
  const errored = (response.socket ?? response.req?.socket)?.errored;
  return (errored as { code?: unknown } | null | undefined)?.code === 'ERR_HTTP_REQUEST_TIMEOUT';
}

export function recordClientClose(response: ServerResponse): void {
  const closed = () => {
    if (response.writableEnded || response.headersSent) return;
    const status = closedByRequestTimeout(response)
      ? SERVER_REQUEST_TIMEOUT_STATUS
      : CLIENT_CLOSED_REQUEST_STATUS;
    closeStatus.set(response, status);
    response.statusCode = status;
  };
  if (response.destroyed) closed();
  else response.prependOnceListener('close', closed);
}

export function answeredStatus(response: ServerResponse, status = response.statusCode): number {
  return closeStatus.get(response) ?? status;
}

const answeredAfterClose = new WeakSet<ServerResponse>();

export function recordAnswerAfterClose(response: ServerResponse, routeStatus: number): boolean {
  if (!response.destroyed || response.headersSent || response.writableEnded) return false;
  if (answeredAfterClose.has(response)) return false;
  answeredAfterClose.add(response);
  response.statusCode = routeStatus;
  return true;
}

export function isUnanswered(response: ServerResponse): boolean {
  return !response.headersSent && !response.writableEnded && !answeredAfterClose.has(response);
}

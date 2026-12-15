export const REQUEST_ID_HEADER = 'x-request-id';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidRequestId(value: string): boolean {
  return REQUEST_ID_RE.test(value);
}

export function fetchRequestId(request: Request): string {
  const supplied = request.headers.get(REQUEST_ID_HEADER);
  return supplied !== null && isValidRequestId(supplied) ? supplied : crypto.randomUUID();
}

export function fetchRequestWithId(request: Request, id = fetchRequestId(request)): Request {
  if (request.headers.get(REQUEST_ID_HEADER) === id) return request;
  const headers = new Headers(request.headers);
  headers.set(REQUEST_ID_HEADER, id);
  return new Request(request.url, {
    method: request.method,
    headers,
    redirect: request.redirect,
    signal: request.signal,
    ...(request.body === null ? {} : { body: request.body, duplex: 'half' }),
  });
}

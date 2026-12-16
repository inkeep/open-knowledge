export const REQUEST_ID_HEADER = 'x-request-id';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function isValidRequestId(value: string): boolean {
  return REQUEST_ID_RE.test(value);
}

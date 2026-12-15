import type {
  PUBLIC_API_ERROR_CODES,
  PUBLIC_API_TRANSPORT_ERROR_CODES,
} from '@inkeep/openknowledge-core/public-api';
import { isValidRequestId, REQUEST_ID_HEADER } from '../http/fetch-request-id.ts';

export {
  fetchRequestId,
  fetchRequestWithId,
  isValidRequestId,
  REQUEST_ID_HEADER,
} from '../http/fetch-request-id.ts';

export type PublicApiErrorCode =
  | (typeof PUBLIC_API_ERROR_CODES)[number]
  | (typeof PUBLIC_API_TRANSPORT_ERROR_CODES)[number];

export const PUBLIC_API_ERROR_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  MISDIRECTED_REQUEST: 421,
  TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_SERVER_ERROR: 500,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
  INSUFFICIENT_STORAGE: 507,
} as const satisfies Readonly<Record<PublicApiErrorCode, number>>;

const CODE_BY_STATUS: ReadonlyMap<number, PublicApiErrorCode> = new Map(
  (Object.keys(PUBLIC_API_ERROR_STATUS) as PublicApiErrorCode[]).map((code) => [
    PUBLIC_API_ERROR_STATUS[code],
    code,
  ]),
);

export function publicApiCodeForStatus(status: number): PublicApiErrorCode {
  return (
    CODE_BY_STATUS.get(status) ??
    (isPublicApiFailureStatus(status) ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST')
  );
}

export const PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS = '2';

export const WRITE_TIMEOUT_MS = 25_000;

export const BRAIN_AUTHENTICATION_CHALLENGE = 'Bearer realm="brain"';

export const BRAIN_INVALID_TOKEN_CHALLENGE = `${BRAIN_AUTHENTICATION_CHALLENGE}, error="invalid_token"`;

export function isPublicApiFailureStatus(status: number): boolean {
  return status >= PUBLIC_API_ERROR_STATUS.INTERNAL_SERVER_ERROR;
}

export function isPublicApiRetryGuidedStatus(status: number): boolean {
  return (
    status === PUBLIC_API_ERROR_STATUS.TOO_MANY_REQUESTS ||
    status === PUBLIC_API_ERROR_STATUS.SERVICE_UNAVAILABLE
  );
}

export function inboundRequestId(request: Request): string | undefined {
  const requestId = request.headers.get(REQUEST_ID_HEADER);
  return requestId !== null && isValidRequestId(requestId) ? requestId : undefined;
}

const PUBLIC_API_PREFIX = '/v1';

export function isPublicApiPath(pathname: string): boolean {
  return pathname === PUBLIC_API_PREFIX || pathname.startsWith(`${PUBLIC_API_PREFIX}/`);
}

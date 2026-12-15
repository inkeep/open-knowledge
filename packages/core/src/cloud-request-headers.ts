import { CLIENT_VERSION_HEADER, CONNECTION_TYPE_HEADER } from './client-version.ts';
import { ASSET_DELIVERY_HEADER } from './constants/asset-links.ts';

export const CLOUD_REQUEST_HEADER = {
  assetSha256: 'openknowledge-sha256',
  expectedPrincipalId: 'openknowledge-expected-principal-id',
  idempotencyKey: 'idempotency-key',
  appVersion: 'openknowledge-cloud-app-version',
} as const;

export const CLOUD_RESPONSE_HEADER = {
  authError: 'openknowledge-auth-error',
  minAppVersion: 'openknowledge-min-app-version',
} as const;

export const EARLIER_APP_VERSION_FLOOR_HEADER = {
  appVersion: 'x-ok-cloud-app-version',
  runtime: 'x-ok-client-runtime',
  minAppVersion: 'x-ok-min-app-version',
} as const;

export function declaredCloudAppVersion(
  read: (name: string) => string | null | undefined,
): string | undefined {
  return (
    read(CLOUD_REQUEST_HEADER.appVersion) ??
    read(EARLIER_APP_VERSION_FLOOR_HEADER.appVersion) ??
    undefined
  );
}

export const CLOUD_AUTH_ERROR = {
  principalMismatch: 'principal_mismatch',
  accountDeactivated: 'account-deactivated',
} as const;

export const CLOUD_AUTHORIZATION_ERROR_PARAMETER = 'ok_auth_error';

export const CLOUD_BRAIN_NOT_FOUND_TEXT = 'Brain not found.';

export const CLOUD_COLLABORATION_REFUSED_EVENT = 'openknowledge:cloud-collaboration-refused';

export interface CloudCollaborationRefusedDetail {
  tabId: string;
}

export const CLOUD_COLLABORATION_CONNECTION_EVENT = 'openknowledge:cloud-collaboration-connection';

export type CloudCollaborationConnectionDetail =
  | { traceId: string; phase: 'open' }
  | { traceId: string; phase: 'close'; code?: number };

export const CLOUD_COMMENTS_TRACE_EVENT = 'openknowledge:cloud-comments-trace';

export interface CloudCommentsTraceDetail {
  traceId: string;
}

export const CLOUD_SEARCH_OPEN_EVENT = 'openknowledge:cloud-search-open';

export const CLOUD_SEARCH_SURFACES = ['command-palette', 'files'] as const;

export interface CloudSearchOpenDetail {
  surface: (typeof CLOUD_SEARCH_SURFACES)[number];
}

export const CLOUD_REPORT_OPEN_EVENT = 'openknowledge:cloud-report-open';

export const CLOUD_REPORT_READY_EVENT = 'openknowledge:cloud-report-ready';

export const CLOUD_REPORT_READY_ATTRIBUTE = 'data-ok-cloud-report-ready';

export const CLOUD_REPORT_MENU_ATTRIBUTE = 'data-ok-cloud-report-menu';

export const CLOUD_REPORT_SIDEBAR_ATTRIBUTE = 'data-ok-cloud-report-sidebar';

export function requestCloudReport<E>(view: {
  readonly Event: new (type: string) => E;
  dispatchEvent(event: E): boolean;
}): void {
  view.dispatchEvent(new view.Event(CLOUD_REPORT_OPEN_EVENT));
}

export const COLLABORATION_CLOSE_REASON = {
  authenticationRefresh: 'Reconnect to refresh authentication',
  authorizationChanged: 'Project authorization changed',
  accessUnavailable: 'Project access unavailable',
} as const;

export const COLLABORATION_REJECTION = {
  permissionDenied: 'permission-denied',
  temporarilyUnavailable: 'temporarily-unavailable',
  residentLimit: 'resident-limit',
  documentOpenFailed: 'document-open-failed',
  documentOpenTooLarge: 'document-open-too-large',
  documentNotText: 'document-not-text',
  editAccessRequired: 'edit-access-required',
  projectOpenFailed: 'project-open-failed',
} as const;

export const CLOUD_RENDERER_REQUEST_HEADERS: readonly string[] = Object.freeze([
  'Content-Type',
  'Authorization',
  'If-Match',
  'If-None-Match',
  'Idempotency-Key',
  CLIENT_VERSION_HEADER.protocol,
  CLIENT_VERSION_HEADER.runtime,
  CONNECTION_TYPE_HEADER,
  CLOUD_REQUEST_HEADER.assetSha256,
  CLOUD_REQUEST_HEADER.expectedPrincipalId,
  CLOUD_REQUEST_HEADER.appVersion,
  ASSET_DELIVERY_HEADER,
  'traceparent',
  'tracestate',
  'baggage',
]);

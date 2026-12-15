import type { LocalServerAdmission, PublicApiPermission } from '../public-api/permission.ts';
import type { LocalEndpointState } from './endpoint.ts';

export const LOCAL_SERVER_ORIGIN_TEXT =
  'The local server accepts only its own HTTP origin (same host and port) and the OpenKnowledge desktop app’s origin. Requests from other sites can return `403` even without an `Origin` header.';

const INGRESS_TEXT =
  'Connect to the local brain server from this computer. No access token is required.';

export const LOCAL_BRAIN_API_PERMISSION = {
  requires: { kind: 'local-server', admission: 'ingress' },
  text: INGRESS_TEXT,
} as const satisfies PublicApiPermission;

const ADMISSION_TEXT: Readonly<Record<LocalServerAdmission, string>> = {
  ingress: INGRESS_TEXT,
  'managed-instance': 'Requires the secret this running server saved when it started.',
  loopback: `${INGRESS_TEXT} Connect directly without a proxy.`,
};

export function localServer(admission: LocalServerAdmission) {
  return {
    requires: { kind: 'local-server', admission },
    text: ADMISSION_TEXT[admission],
  } as const satisfies PublicApiPermission;
}

const LOCAL_ENDPOINT_ADMISSION_TEXT =
  'Requires the desktop background process. The local brain server returns `404`.';

export function localEndpoint(...states: LocalEndpointState[]) {
  return {
    requires: { kind: 'local-endpoint', states },
    text: LOCAL_ENDPOINT_ADMISSION_TEXT,
  } as const satisfies PublicApiPermission;
}

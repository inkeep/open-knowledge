import { timingSafeEqual } from 'node:crypto';
import { APP_SHELL_ORIGIN } from '../../app-shell-origin.ts';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ENDPOINT_RELAY_SUBPROTOCOL,
} from '../../local-api/endpoint.ts';

export type LocalEndpointHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

export interface LocalEndpointLaunch {
  readonly port: number;
  readonly capability: string;
}

export type LocalEndpointRefusal =
  | { readonly kind: 'refused'; readonly status: 421; readonly reason: 'host' }
  | { readonly kind: 'refused'; readonly status: 403; readonly reason: 'origin' | 'capability' };

export type LocalEndpointRequestAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'preflight' }
  | LocalEndpointRefusal;

export type LocalEndpointUpgradeAdmission =
  | { readonly kind: 'admitted'; readonly protocol: typeof LOCAL_ENDPOINT_RELAY_SUBPROTOCOL }
  | LocalEndpointRefusal;

function singleValue(headers: LocalEndpointHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function constantTimeEqual(offered: string, expected: string): boolean {
  const a = Buffer.from(offered);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const CAPABILITY_REFUSAL: LocalEndpointRefusal = {
  kind: 'refused',
  status: 403,
  reason: 'capability',
};

function hostOrOriginRefusal(
  headers: LocalEndpointHeaders,
  launch: LocalEndpointLaunch,
): LocalEndpointRefusal | undefined {
  const named = singleValue(headers, ':authority') ?? singleValue(headers, 'host');
  if (named !== `${LOCAL_ENDPOINT_HOST}:${launch.port}`)
    return { kind: 'refused', status: 421, reason: 'host' };
  if (singleValue(headers, 'origin') !== APP_SHELL_ORIGIN)
    return { kind: 'refused', status: 403, reason: 'origin' };
  return undefined;
}

export function admitLocalEndpointRequest(
  request: { readonly method: string | undefined; readonly headers: LocalEndpointHeaders },
  launch: LocalEndpointLaunch,
): LocalEndpointRequestAdmission {
  const refusal = hostOrOriginRefusal(request.headers, launch);
  if (refusal !== undefined) return refusal;
  if (request.method === 'OPTIONS') return { kind: 'preflight' };
  const capability = singleValue(request.headers, LOCAL_ENDPOINT_CAPABILITY_HEADER);
  if (capability === undefined || !constantTimeEqual(capability, launch.capability))
    return CAPABILITY_REFUSAL;
  return { kind: 'admitted' };
}

export function admitLocalEndpointUpgrade(
  request: { readonly headers: LocalEndpointHeaders },
  launch: LocalEndpointLaunch,
): LocalEndpointUpgradeAdmission {
  const refusal = hostOrOriginRefusal(request.headers, launch);
  if (refusal !== undefined) return refusal;
  const offered = (singleValue(request.headers, 'sec-websocket-protocol') ?? '')
    .split(',')
    .map((protocol) => protocol.trim());
  const capability = offered
    .find((protocol) => protocol.startsWith(LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX))
    ?.slice(LOCAL_ENDPOINT_CAPABILITY_SUBPROTOCOL_PREFIX.length);
  if (
    !offered.includes(LOCAL_ENDPOINT_RELAY_SUBPROTOCOL) ||
    capability === undefined ||
    !constantTimeEqual(capability, launch.capability)
  )
    return CAPABILITY_REFUSAL;
  return { kind: 'admitted', protocol: LOCAL_ENDPOINT_RELAY_SUBPROTOCOL };
}

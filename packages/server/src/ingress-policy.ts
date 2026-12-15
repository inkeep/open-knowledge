import type { IncomingMessage } from 'node:http';
import type { ConnectionTypeReading } from '@inkeep/openknowledge-core';
import { isAllowedAgentHostOrigin, isAllowedApiOrigin, isOpaqueOrigin } from './api-origin.ts';
import type { PinoLogger } from './logger.ts';
import { isAllowedWorkspaceHostHeader, isLoopbackAddress } from './loopback.ts';

const FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'forwarded',
  'x-real-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'cf-connecting-ip',
  'fastly-client-ip',
  'true-client-ip',
] as const;

export function hasForwardingHeaders(req: Pick<IncomingMessage, 'headers'>): boolean {
  return FORWARDING_HEADERS.some((h) => req.headers[h] !== undefined);
}

export const HOST_NOT_ADMITTED_REMEDIATION =
  'A local server serves only this machine and admits only a loopback Host (localhost, 127.0.0.1 or [::1]). To reach a brain from another machine, use OpenKnowledge Cloud.';

export const PAGE_NOT_ADMITTED_REMEDIATION =
  'A local server admits only the pages it serves itself and the OpenKnowledge app, so a page from another site or another local port is refused. A client that sends no Origin header, such as the CLI or an agent, is admitted. To reach a brain from another machine, use OpenKnowledge Cloud.';

export const BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION =
  "The brain MCP endpoint (/brain-mcp, which runs commands over the brain's files) admits only the pages the local server serves itself and the OpenKnowledge app.";

export const SCHEME_NOT_ADMITTED_REMEDIATION =
  'No setting admits this origin: a local server admits only the pages it serves itself and the OpenKnowledge app.';

export function isHttpOrigin(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const { protocol } = new URL(origin);
  return protocol === 'http:' || protocol === 'https:';
}

export function originRefusalRemediation(origin: string): string {
  return isHttpOrigin(origin) ? PAGE_NOT_ADMITTED_REMEDIATION : SCHEME_NOT_ADMITTED_REMEDIATION;
}

export function isPeerAdmitted(remoteAddress: string | undefined): boolean {
  return isLoopbackAddress(remoteAddress);
}

export function isHostAdmitted(host: string | undefined): boolean {
  return isAllowedWorkspaceHostHeader(host);
}

export function isOriginAdmitted(origin: string, host: string | undefined): boolean {
  return isAllowedApiOrigin(origin, host);
}

export const OPAQUE_ORIGIN_REFUSAL_DETAIL =
  'Requests from a null or file: origin are refused. Send the request from a page the local server serves itself, the OpenKnowledge app, or a client that sends no Origin header.';

export type OriginAdmission =
  | { readonly admitted: true; readonly corsGrant: boolean }
  | { readonly admitted: false; readonly detail: string };

export type AdmitPageOrigin = (
  origin: string | undefined,
  method: string | undefined,
  host: string | undefined,
) => OriginAdmission;

export function admitRequestOrigin(
  origin: string | undefined,
  _method: string | undefined,
  host: string | undefined,
): OriginAdmission {
  return admitOrigin(origin, (page) => isOriginAdmitted(page, host));
}

export function admitAgentHostOrigin(
  origin: string | undefined,
  _method: string | undefined,
): OriginAdmission {
  return admitOrigin(origin, isAllowedAgentHostOrigin);
}

function admitOrigin(
  origin: string | undefined,
  isAdmitted: (origin: string) => boolean,
): OriginAdmission {
  if (origin === undefined || isAdmitted(origin)) return { admitted: true, corsGrant: true };
  return {
    admitted: false,
    detail: isOpaqueOrigin(origin)
      ? OPAQUE_ORIGIN_REFUSAL_DETAIL
      : originRefusalRemediation(origin),
  };
}

function writesFromThisMachine(origin: string | undefined, host: string | undefined): boolean {
  return origin === undefined || isAllowedApiOrigin(origin, host);
}

const loopbackConnections = new WeakSet<object>();

export function recordConnectionPeer(
  connectionRequest: object,
  upgrade: Pick<IncomingMessage, 'headers'> & {
    readonly socket: Pick<IncomingMessage['socket'], 'remoteAddress'>;
  },
): void {
  if (isLoopbackAddress(upgrade.socket.remoteAddress) && !hasForwardingHeaders(upgrade))
    loopbackConnections.add(connectionRequest);
}

export function connectionFromThisMachine(connectionRequest: unknown): boolean {
  return (
    typeof connectionRequest === 'object' &&
    connectionRequest !== null &&
    loopbackConnections.has(connectionRequest) &&
    writesFromThisMachine(requestOrigin(connectionRequest), requestHost(connectionRequest))
  );
}

function requestHeader(request: unknown, name: 'origin' | 'host'): string | undefined {
  const headers = (request as { headers?: unknown } | undefined)?.headers;
  if (typeof headers !== 'object' || headers === null) return undefined;
  if (typeof (headers as Headers).get === 'function') {
    return (headers as Headers).get(name) ?? undefined;
  }
  const value = (headers as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

export function requestOrigin(request: unknown): string | undefined {
  return requestHeader(request, 'origin');
}

export function requestHost(request: unknown): string | undefined {
  return requestHeader(request, 'host');
}

export function isBrainMcpOriginAdmitted(origin: string, host: string | undefined): boolean {
  const admission = admitRequestOrigin(origin, undefined, host);
  return admission.admitted && admission.corsGrant;
}

export function brainMcpOriginRefusal(origin: string): string {
  return isHttpOrigin(origin)
    ? BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION
    : SCHEME_NOT_ADMITTED_REMEDIATION;
}

export function tripsForwardedHeaderTripwire(req: Pick<IncomingMessage, 'headers'>): boolean {
  return hasForwardingHeaders(req);
}

export type ForwardedRefusalCaller =
  | 'mcp-mount'
  | 'native-api-surface'
  | 'native-mcp-surface'
  | 'collab-upgrade'
  | 'ws-upgrade';

let warnedForwardedHeaderRefusal = false;

export function __resetWarnedForwardedHeaderRefusalForTests(): void {
  warnedForwardedHeaderRefusal = false;
}

export function warnForwardedHeaderRefusalOnce(
  log: PinoLogger,
  handler: ForwardedRefusalCaller,
): void {
  if (warnedForwardedHeaderRefusal) return;
  warnedForwardedHeaderRefusal = true;
  log.warn(
    { handler },
    '[ingress] refused a request carrying a forwarding header (X-Forwarded-For etc.): a local server serves only this machine, so every surface except the /healthz probe refuses proxied requests (APIs 403, /collab upgrades dropped). To reach a project from another machine, use OpenKnowledge Cloud. Warned once per process; every refusal is still logged at warn level (HTTP refusals additionally as api.error, counted in ok.api.error.count).',
  );
}

export interface IngressRequestContext {
  requestId: string | undefined;
  peerClass: 'loopback' | 'external' | 'unknown';
  connectionType: ConnectionTypeReading;
  actor: undefined;
}

const ingressContexts = new WeakMap<IncomingMessage, IngressRequestContext>();

export function stampIngressContext(
  req: IncomingMessage,
  input: { requestId?: string | undefined; connectionType?: ConnectionTypeReading },
): IngressRequestContext {
  const peer = req.socket?.remoteAddress;
  const context: IngressRequestContext = {
    requestId: input.requestId,
    peerClass: peer === undefined ? 'unknown' : isLoopbackAddress(peer) ? 'loopback' : 'external',
    connectionType: input.connectionType,
    actor: undefined,
  };
  ingressContexts.set(req, context);
  return context;
}

export function getIngressContext(req: IncomingMessage): IngressRequestContext | undefined {
  return ingressContexts.get(req);
}

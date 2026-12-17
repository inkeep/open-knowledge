import { timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  AGENT_CONNECTION_TYPES,
  CONNECTION_TYPE_HEADER,
  isAgentConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from '@inkeep/openknowledge-core/cloud-constants';
import { normalizeAgentDisplayName } from '@inkeep/openknowledge-core/public-api';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../../agent-identity.ts';
import { sentBrainConnectionId } from '../shared/caller.ts';
import { isToolCall, parseMcpJson, readCappedMcpBody } from '../shared/request-body.ts';
import { jsonRpcIdOf, mcpRequestTooLarge, mcpTransportError } from '../shared/transport-error.ts';
import { HOST_ENDING_CODE } from './forward.ts';
import { createFederatedMcpFetch } from './http.ts';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

const EARLIER_GATEWAY_SCOPE_HEADERS = [
  'x-ok-project-id',
  'x-ok-pinned-brain-id',
  'x-ok-brain',
  'x-ok-client-cwd',
];

export interface GatewayRequestScope {
  readonly cwd?: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly connectionId?: string;
}

export interface GatewayFetchOptions {
  readonly version: string;
  readonly tokenPath: string;
  readonly tokenRecovery?: string;
  readonly token: () => string | null;
  readonly projectsFor: (scope: GatewayRequestScope) => FederatedBrains;
  readonly projectIndex?: FederatedServeOptions['projectIndex'];
  readonly instructions?: () => string | undefined;
  readonly heartbeat?: {
    readonly path: string;
    readonly record: (request: Request, body: unknown) => Response;
  };
  readonly ownerProof?: {
    readonly path: string;
    readonly answer: (requestUrl: string) => string | null;
  };
  readonly deviceSettings?: FederatedServeOptions['deviceSettings'];
  readonly admitCall?: () => GatewayCallRefusal | undefined;
}

export interface GatewayCallRefusal {
  readonly ending: string;
}

export type GatewayFetch = (request: Request) => Promise<Response>;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function bearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function sameToken(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function loopbackHost(request: Request): boolean {
  const host = request.headers.get('host');
  if (!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

function pinnedBrain(headers: Headers): string | undefined | null {
  const header = headers.get(GATEWAY_BRAIN_HEADER);
  if (header === null) return undefined;
  const selector = header.trim();
  if (!selector) return null;
  try {
    return decodeURIComponent(selector);
  } catch {
    return null;
  }
}

const EARLIER_CLIENT_MESSAGE =
  'This agent connection comes from an earlier OpenKnowledge than the background process, so nothing ran. Update the OpenKnowledge command the agent runs, then restart the agent session.';

async function readBody(request: Request): Promise<unknown | Response> {
  const bytes = await readCappedMcpBody(request);
  if (bytes === null) return mcpRequestTooLarge();
  try {
    return parseMcpJson(bytes);
  } catch {
    return mcpTransportError(400, 'parse-error', 'Parse error.');
  }
}

export function createGatewayFetch(options: GatewayFetchOptions): GatewayFetch {
  const federated = createFederatedMcpFetch(options.version);
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/.well-known/'))
      return mcpTransportError(404, 'not-found', 'Not found.');
    if (request.headers.has('origin'))
      return mcpTransportError(
        403,
        'origin-refused',
        'The OpenKnowledge gateway does not accept requests from web pages.',
      );
    if (!loopbackHost(request))
      return mcpTransportError(403, 'host-refused', 'The gateway answers only on 127.0.0.1.');
    if (options.ownerProof && url.pathname === options.ownerProof.path) {
      if (request.method !== 'GET')
        return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
          headers: { Allow: 'GET' },
        });
      const answer = options.ownerProof.answer(request.url);
      if (answer === null)
        return mcpTransportError(400, 'invalid-nonce', 'Send a 64-character hex nonce.');
      return new Response(answer, { headers: { 'content-type': 'application/json' } });
    }
    const expected = options.token();
    const presented = bearer(request);
    if (expected === null || presented === null || !sameToken(presented, expected))
      return mcpTransportError(
        401,
        'token-invalid',
        options.tokenRecovery ??
          `Send the token from ${options.tokenPath} as an Authorization: Bearer header.`,
      );
    if (options.heartbeat && url.pathname === options.heartbeat.path) {
      if (request.method !== 'POST')
        return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
          headers: { Allow: 'POST' },
        });
      const beat = await readBody(request);
      return beat instanceof Response ? beat : options.heartbeat.record(request, beat);
    }
    if (url.pathname !== '/mcp')
      return /^\/[^/]+\/mcp$/.test(url.pathname)
        ? mcpTransportError(409, 'client-outdated', EARLIER_CLIENT_MESSAGE)
        : mcpTransportError(404, 'not-found', 'Not found.');
    const pinned = pinnedBrain(request.headers);
    if (pinned === null)
      return mcpTransportError(
        400,
        'invalid-brain',
        `Send ${GATEWAY_BRAIN_HEADER} as a percent-encoded brain name, or leave it out.`,
      );
    if (request.method !== 'POST')
      return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
        headers: { Allow: 'POST' },
      });
    if (
      EARLIER_GATEWAY_SCOPE_HEADERS.some((name) => request.headers.has(name)) &&
      !request.headers.has(GATEWAY_BRAIN_ID_HEADER) &&
      !request.headers.has(GATEWAY_BRAIN_HEADER) &&
      !request.headers.has(GATEWAY_CLIENT_CWD_HEADER)
    )
      return mcpTransportError(409, 'client-outdated', EARLIER_CLIENT_MESSAGE);
    const connectionType = request.headers.get(CONNECTION_TYPE_HEADER) ?? undefined;
    if (connectionType !== undefined && !isAgentConnectionType(connectionType))
      return mcpTransportError(
        400,
        'invalid-request',
        `${CONNECTION_TYPE_HEADER} has a value that is not allowed here. Send one of ${AGENT_CONNECTION_TYPES.join(', ')}.`,
      );
    const body = await readBody(request);
    if (body instanceof Response) return body;
    if (Array.isArray(body) ? body.some(isToolCall) : isToolCall(body)) {
      const refused = options.admitCall?.();
      if (refused !== undefined)
        return mcpTransportError(503, HOST_ENDING_CODE, refused.ending, {
          retryable: true,
          id: jsonRpcIdOf(body),
        });
    }
    const cwd = request.headers.get(GATEWAY_CLIENT_CWD_HEADER)?.trim();
    const connectionId = request.headers.get(MCP_SESSION_ID_HEADER)?.trim();
    const acceptedConnectionId =
      sentBrainConnectionId(connectionId) === undefined ? undefined : connectionId;
    const sessionName = normalizeAgentDisplayName(request.headers.get(MCP_SESSION_NAME_HEADER));
    const pinnedId = request.headers.get(GATEWAY_BRAIN_ID_HEADER)?.trim();
    const scope: GatewayRequestScope = {
      ...(cwd && isAbsolute(cwd) ? { cwd } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(pinnedId ? { pinnedId } : {}),
      ...(acceptedConnectionId ? { connectionId: acceptedConnectionId } : {}),
    };
    const instructions = options.instructions?.();
    return federated(request, body, options.projectsFor(scope), {
      listChanged: true,
      route: 'local-mcp',
      identity: {
        ...(acceptedConnectionId ? { connectionId: acceptedConnectionId } : {}),
        ...(sessionName === null ? {} : { agentName: sessionName }),
        ...(connectionType === undefined ? {} : { connectionType }),
      },
      ...(options.projectIndex ? { projectIndex: options.projectIndex } : {}),
      ...(instructions ? { instructions } : {}),
      ...(options.deviceSettings ? { deviceSettings: options.deviceSettings } : {}),
    });
  };
}

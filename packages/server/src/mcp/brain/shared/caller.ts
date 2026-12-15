import { createHash, randomUUID } from 'node:crypto';
import { validateAgentId } from '../../../agent-id-validation.ts';
import type { BrainActionAccess } from '../../../brain-action-authority.ts';
import type { ResolvedClient, ResolvedPrincipal } from '../../../identity/principal-resolver.ts';
import type { WriterActor } from '../../../identity/resolve-actor.ts';
import type { AgentRunDoor } from '../../../identity/run-binding.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../../agent-identity.ts';
import { forwardedIdentityHeaders } from '../generated/binding/in-process.ts';
import type { ForwardedAgentIdentity } from '../generated/binding/types.ts';

export type CallerHeaders = Readonly<Record<string, string | undefined>>;

export interface BrainCaller {
  readonly actionAccess?: BrainActionAccess;
  readonly agentName?: string;
  readonly connectionId?: string;
  readonly derivedConnection?: boolean;
  readonly session: string;
  readonly actor: string;
  readonly onBehalfOf?: string | null;
  readonly onBehalfOfName?: string;
  readonly writer?: WriterActor;
}

const UNNAMED_AGENT = 'mcp';

const AGENT_ACTOR_PREFIX = 'agent-';

export const BRAIN_MCP_CONNECTION_PREFIX = connectionPrefix('mcp');

const SIGN_IN_CONNECTION_PREFIX = 'sign-in-';

const CALLER_CONNECTION_PREFIX = 'caller-';

function headerValue(headers: CallerHeaders | undefined, name: string): string | undefined {
  return headers?.[name];
}

function sentConnection(value: string | undefined, door: AgentRunDoor): string | undefined {
  const sent = validateAgentId(value) ?? undefined;
  const reserved =
    sent?.startsWith(SIGN_IN_CONNECTION_PREFIX) ||
    (door === 'api' && sent?.startsWith(CALLER_CONNECTION_PREFIX));
  return reserved ? undefined : sent;
}

function signInConnection(
  principalId: string,
  client: Pick<ResolvedClient, 'id' | 'signIn'> | undefined,
  brainId: string | undefined,
): string | undefined {
  if (!client?.signIn) return undefined;
  const { resource, sessionId } = client.signIn;
  const digest = createHash('sha256')
    .update(`${principalId}\n${client.id}\n${resource}\n${sessionId}`)
    .update(brainId === undefined ? '' : `\n${brainId}`)
    .digest('base64url');
  return `${SIGN_IN_CONNECTION_PREFIX}${digest}`;
}

export function sentBrainConnectionId(
  value: string | undefined,
  door: AgentRunDoor = 'mcp',
): string | undefined {
  const connection = sentConnection(value, door);
  return connection === undefined ? undefined : connectionForDoor(connection, door);
}

function connectionPrefix(door: AgentRunDoor): string {
  return `${door}-`;
}

function connectionForDoor(connection: string, door: AgentRunDoor): string {
  return `${connectionPrefix(door)}${connection}`;
}

export function brainCaller(
  verifiedPrincipalId: string,
  headers: CallerHeaders | undefined,
  verifiedPrincipalName?: string,
  verifiedClient?: Pick<ResolvedClient, 'id' | 'signIn'>,
  door: AgentRunDoor = 'mcp',
  brainId?: string,
): BrainCaller {
  const label = (name: string) => validateAgentId(headerValue(headers, name)) ?? undefined;
  const sent = sentConnection(headerValue(headers, MCP_SESSION_ID_HEADER), door);
  const connection = sent ?? signInConnection(verifiedPrincipalId, verifiedClient, brainId);
  const connectionId =
    sent !== undefined && verifiedClient !== undefined && door === 'mcp'
      ? scopedConnectionSession(
          'agent',
          headers,
          door,
          { id: verifiedPrincipalId },
          verifiedClient,
          brainId,
        )
      : connection === undefined
        ? undefined
        : connectionForDoor(connection, door);
  const agentName = label(MCP_SESSION_NAME_HEADER);
  return {
    ...(agentName === undefined ? {} : { agentName }),
    connectionId,
    derivedConnection: connection?.startsWith(SIGN_IN_CONNECTION_PREFIX) === true,
    session: connectionId ?? connectionForDoor(randomUUID(), door),
    actor: `${AGENT_ACTOR_PREFIX}${agentName ?? UNNAMED_AGENT}`,
    onBehalfOf: verifiedPrincipalId,
    onBehalfOfName: verifiedPrincipalName,
  };
}

export function scopedConnectionSession(
  kind: 'unnamed' | 'agent',
  headers: CallerHeaders | undefined,
  door: AgentRunDoor,
  principal?: Pick<ResolvedPrincipal, 'id'>,
  client?: Pick<ResolvedClient, 'id'>,
  brainId?: string,
): string | undefined {
  const sent = sentConnection(headerValue(headers, MCP_SESSION_ID_HEADER), door);
  if (sent === undefined) return undefined;
  if (principal === undefined) return connectionForDoor(sent, door);
  const digest = createHash('sha256')
    .update(kind === 'agent' ? 'agent\n' : '')
    .update(`${principal.id}\n${client?.id ?? ''}\n${sent}`)
    .update(brainId === undefined ? '' : `\n${brainId}`)
    .digest('base64url');
  return connectionForDoor(`${CALLER_CONNECTION_PREFIX}${digest}`, door);
}

export function apiAgentConnection(
  headers: CallerHeaders | undefined,
  principal?: Pick<ResolvedPrincipal, 'id'>,
  client?: Pick<ResolvedClient, 'id' | 'signIn'>,
): string | undefined {
  const scoped = scopedConnectionSession('agent', headers, 'api', principal, client);
  if (scoped !== undefined || principal === undefined) return scoped;
  return brainCaller(principal.id, headers, undefined, client, 'api').connectionId;
}

export function forwardedApiSession(
  identity: ForwardedAgentIdentity,
  caller: BrainCaller,
  principal: Pick<ResolvedPrincipal, 'id'>,
  client: Pick<ResolvedClient, 'id' | 'signIn'> | undefined,
): string | undefined {
  const forwarded = forwardedIdentityHeaders(
    identity,
    identity.connectionId !== undefined || caller.connectionId === undefined
      ? undefined
      : callerAgentIdentity(caller),
  );
  if (forwarded[MCP_SESSION_ID_HEADER] === undefined) return undefined;
  return forwarded[MCP_SESSION_NAME_HEADER] === undefined
    ? scopedConnectionSession('unnamed', forwarded, 'api', principal, client)
    : apiAgentConnection(forwarded, principal, client);
}

export function isServerDerivedConnection(connection: string): boolean {
  return (
    connection.startsWith(connectionPrefix('api')) ||
    connection.startsWith(connectionForDoor(SIGN_IN_CONNECTION_PREFIX, 'mcp'))
  );
}

export function sentApiConnection(headers: CallerHeaders | undefined): string | undefined {
  return sentConnection(headerValue(headers, MCP_SESSION_ID_HEADER), 'api');
}

function clientNameSlug(clientName: string | undefined): string | undefined {
  return clientName?.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

export function callerWithClientName(
  caller: BrainCaller,
  clientName: string | undefined,
): BrainCaller {
  const fallback = validateAgentId(clientName) ?? validateAgentId(clientNameSlug(clientName));
  return caller.agentName === undefined &&
    caller.actor === `${AGENT_ACTOR_PREFIX}${UNNAMED_AGENT}` &&
    fallback !== null
    ? { ...caller, actor: `${AGENT_ACTOR_PREFIX}${fallback}` }
    : caller;
}

export function callerAgentIdentity(caller: BrainCaller): {
  readonly connectionId: string;
  readonly agentName: string;
  readonly connectionType?: string;
} {
  const connectionType = caller.writer?.connectionType;
  return {
    connectionId: caller.connectionId ?? caller.session,
    agentName: caller.actor.slice(AGENT_ACTOR_PREFIX.length),
    ...(connectionType === null || connectionType === undefined ? {} : { connectionType }),
  };
}

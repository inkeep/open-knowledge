import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { apiAgentConnection, brainCaller } from '../mcp/brain/shared/caller.ts';
import type { AgentRunIdentity } from '../mcp/brain/shared/run.ts';
import type { AgentRunAttribution } from './operations.ts';

export type MemberAgentAttribution = AgentRunAttribution & { readonly onBehalfOf: string };

function publicAgentCaller(
  principalId: string,
  headers: Readonly<Record<string, string>>,
  agent: { readonly connectionId: string; readonly agentName: string },
  identity?: Pick<AgentRunIdentity, 'principal' | 'client'>,
) {
  const admittedHeaders = {
    ...headers,
    [SESSION_ID_HEADER]: agent.connectionId,
    [SESSION_NAME_HEADER]: agent.agentName,
  };
  const connection = apiAgentConnection(admittedHeaders, identity?.principal, identity?.client);
  return {
    ...brainCaller(principalId, admittedHeaders, undefined, identity?.client, 'api'),
    agentName: agent.agentName,
    actor: `agent-${agent.agentName}`,
    ...(connection === undefined ? {} : { session: connection, connectionId: connection }),
  };
}

export function publicAgentAttribution(
  principalId: string,
  headers: Readonly<Record<string, string>>,
  agent: { readonly connectionId: string; readonly agentName: string },
): AgentRunAttribution {
  const caller = publicAgentCaller(principalId, headers, agent);
  return {
    actor: caller.actor,
    session: caller.session,
    ...(caller.connectionId === undefined ? {} : { connectionId: caller.connectionId }),
  };
}

export function memberAgentAttribution(
  identity: Pick<AgentRunIdentity, 'principal' | 'client'>,
  headers: Readonly<Record<string, string>>,
  agent: { readonly connectionId: string; readonly agentName: string },
): MemberAgentAttribution {
  const caller = publicAgentCaller(identity.principal.id, headers, agent, identity);
  return {
    actor: caller.actor,
    session: caller.session,
    onBehalfOf: identity.principal.id,
    ...(caller.connectionId === undefined ? {} : { connectionId: caller.connectionId }),
  };
}

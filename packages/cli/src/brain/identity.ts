import {
  agentConnectionType,
  type ClientConnectionType,
  CONNECTION_TYPE_HEADER,
  parseConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import { OK_AGENT_NAME_ENV, OK_CONNECTION_ID_ENV } from '@inkeep/openknowledge-core/constants/mcp';
import {
  isHeaderRepresentable,
  parseAgentIdentityHeaderValues,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import {
  type ForwardedAgentIdentity,
  validateAgentId,
} from '@inkeep/openknowledge-server/brain-forwarding';

export type AgentEnvironment = Readonly<Record<string, string | undefined>>;

export type AgentDoor = 'cli' | 'mcp';

export interface ResolvedAgentIdentity extends ForwardedAgentIdentity {
  readonly connectionType: ClientConnectionType;
}

export type PublicIdentityHeaders =
  | { readonly kind: 'headers'; readonly headers: Readonly<Record<string, string>> }
  | {
      readonly kind: 'unrepresentable';
      readonly field: typeof SESSION_ID_HEADER | typeof SESSION_NAME_HEADER;
    };

export function unrepresentableIdentityMessage(
  refusal: Extract<PublicIdentityHeaders, { kind: 'unrepresentable' }>,
): string {
  return refusal.field === SESSION_NAME_HEADER
    ? 'The agent name can hold only Latin-1 characters (up to U+00FF) and no ASCII control character other than tab. Set OK_AGENT_NAME to a name without them.'
    : 'The connection ID can hold only ASCII letters, digits, _ and -. Set OK_CONNECTION_ID to such an ID.';
}

function detectedIdentity(env: AgentEnvironment): ForwardedAgentIdentity {
  const sessionMarkers = [
    ['CODEX_THREAD_ID', 'codex'],
    ['CURSOR_CONVERSATION_ID', 'cursor'],
  ] as const;
  for (const [key, agentName] of sessionMarkers) {
    if (env[key] !== undefined) return { agentName, connectionId: env[key] };
  }
  if (env.CLAUDECODE) return { agentName: 'claude-code', connectionId: env.CLAUDE_CODE_SESSION_ID };
  for (const [key, agentName] of [
    ['COPILOT_AGENT_SESSION_ID', 'copilot'],
    ['PI_SESSION_ID', 'pi'],
    ['OPENCODE_SESSION_ID', 'opencode'],
  ] as const) {
    if (env[key] !== undefined) return { agentName, connectionId: env[key] };
  }
  if (env.GEMINI_CLI) return { agentName: 'gemini' };
  if (env.CURSOR_AGENT) return { agentName: 'cursor' };
  if (env.ANTIGRAVITY_AGENT) return { agentName: 'antigravity' };
  if (env.OPENCODE === '1') return { agentName: 'opencode' };
  if (env.OPENCLAW_SHELL === 'exec') return { agentName: 'openclaw' };
  return {
    agentName: env.AI_AGENT?.trim()
      .toLowerCase()
      .replace(/_[0-9][a-z0-9.-]*_agent$/, ''),
  };
}

export function resolveAgentIdentity(
  env: AgentEnvironment,
  door: AgentDoor,
): ResolvedAgentIdentity {
  const detected = detectedIdentity(env);
  const agentName = validateAgentId(env[OK_AGENT_NAME_ENV] ?? detected.agentName) ?? undefined;
  const connectionId =
    validateAgentId(env[OK_CONNECTION_ID_ENV] ?? detected.connectionId) ?? undefined;
  return {
    connectionType: agentConnectionType(env, door),
    ...(agentName === undefined ? {} : { agentName }),
    ...(connectionId === undefined ? {} : { connectionId }),
  };
}

export function forwardedTypeHeaders(
  identity: ForwardedAgentIdentity | undefined,
): Record<string, string> {
  const type =
    identity === undefined
      ? agentConnectionType(process.env, 'mcp')
      : parseConnectionType(identity.connectionType);
  return type === undefined || type === 'invalid' ? {} : { [CONNECTION_TYPE_HEADER]: type };
}

export function cliClientInfo(
  env: AgentEnvironment,
  version: string,
): { readonly name?: string; readonly version: string } {
  const { agentName } = resolveAgentIdentity(env, 'cli');
  return { ...(agentName === undefined ? {} : { name: agentName }), version };
}

export function publicAgentIdentityHeaders(env: AgentEnvironment): PublicIdentityHeaders {
  const detected = detectedIdentity(env);
  const detectedName = parseAgentIdentityHeaderValues(undefined, detected.agentName);
  return publicIdentityHeaders(
    agentConnectionType(env, 'cli'),
    env[OK_AGENT_NAME_ENV] ?? (detectedName.kind === 'named' ? detectedName.agentName : undefined),
    env[OK_CONNECTION_ID_ENV] ?? detected.connectionId,
  );
}

export function publicForwardedAgentIdentityHeaders(
  identity: ForwardedAgentIdentity | undefined,
): PublicIdentityHeaders {
  const connectionType = parseConnectionType(identity?.connectionType);
  return publicIdentityHeaders(
    connectionType === 'invalid' ? undefined : connectionType,
    identity?.agentName,
    identity?.connectionId,
  );
}

function publicIdentityHeaders(
  connectionType: ClientConnectionType | undefined,
  agentName: string | undefined,
  connectionId: string | undefined,
): PublicIdentityHeaders {
  const session = sessionHeaders(agentName, connectionId);
  if (session.kind === 'unrepresentable' || connectionType === undefined) return session;
  return {
    kind: 'headers',
    headers: { [CONNECTION_TYPE_HEADER]: connectionType, ...session.headers },
  };
}

function sessionHeaders(
  agentName: string | undefined,
  connectionId: string | undefined,
): PublicIdentityHeaders {
  if (agentName !== undefined && !isHeaderRepresentable(agentName))
    return { kind: 'unrepresentable', field: SESSION_NAME_HEADER };
  if (connectionId !== undefined && !isHeaderRepresentable(connectionId))
    return { kind: 'unrepresentable', field: SESSION_ID_HEADER };
  const parsed = parseAgentIdentityHeaderValues(connectionId, agentName);
  if (parsed.kind === 'invalid') return sessionHeaderValues(connectionId, agentName);
  return sessionHeaderValues(
    parsed.kind === 'identified' ? parsed.connectionId : undefined,
    parsed.kind === 'absent' ? undefined : parsed.agentName,
  );
}

function sessionHeaderValues(
  connectionId: string | undefined,
  agentName: string | undefined,
): PublicIdentityHeaders {
  return {
    kind: 'headers',
    headers: {
      ...(connectionId === undefined ? {} : { [SESSION_ID_HEADER]: connectionId }),
      ...(agentName === undefined ? {} : { [SESSION_NAME_HEADER]: agentName }),
    },
  };
}

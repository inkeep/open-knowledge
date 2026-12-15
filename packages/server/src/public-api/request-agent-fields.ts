import {
  CLIENT_CONNECTION_TYPES,
  CONNECTION_TYPE_HEADER,
  refusesConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  type AgentIdentityHeaderValues,
  parseAgentIdentityHeaderValues,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';

type RequestAgentFields = {
  readonly agentId?: string;
  readonly agentName?: string;
};

export const UNKNOWN_TYPE = `Unknown ${CONNECTION_TYPE_HEADER} value.`;
export const UNKNOWN_TYPE_DETAIL = `Send one of ${CLIENT_CONNECTION_TYPES.join(', ')} in ${CONNECTION_TYPE_HEADER}.`;
const INVALID_AGENT_IDENTITY_DETAIL = `Send a ${SESSION_ID_HEADER} of 1 to 64 ASCII letters, digits, _ or -, a nonempty ${SESSION_NAME_HEADER}, or both; or leave both out to credit the change to the signed-in person.`;

function requestAgentIdentity(request: Request): AgentIdentityHeaderValues {
  return parseAgentIdentityHeaderValues(
    request.headers.get(SESSION_ID_HEADER),
    request.headers.get(SESSION_NAME_HEADER),
  );
}

export function invalidAgentIdentity(field: string): { message: string; detail: string } {
  return {
    message: `${field} is invalid.`,
    detail: INVALID_AGENT_IDENTITY_DETAIL,
  };
}

function requestAgentFields(
  identity: Exclude<AgentIdentityHeaderValues, { kind: 'invalid' }>,
): RequestAgentFields {
  if (identity.kind !== 'identified') return {};
  return {
    agentId: identity.connectionId,
    ...(identity.agentName === undefined ? {} : { agentName: identity.agentName }),
  };
}

interface RequestAgentContext {
  readonly request: Request;
  readonly agentIdentity?: AgentIdentityHeaderValues;
}

export function requestAgentForWrite(context: RequestAgentContext) {
  if (refusesConnectionType((name) => context.request.headers.get(name)))
    throw new BrainOperationRefusal(400, 'urn:openknowledge:error:invalid-request', UNKNOWN_TYPE, {
      details: { detail: UNKNOWN_TYPE_DETAIL },
    });
  const identity = context.agentIdentity ?? requestAgentIdentity(context.request);
  if (identity.kind === 'invalid') {
    const invalid = invalidAgentIdentity(identity.field);
    throw new BrainOperationRefusal(
      400,
      'urn:openknowledge:error:invalid-request',
      invalid.message,
      {
        details: { detail: invalid.detail },
      },
    );
  }
  return { identity, fields: requestAgentFields(identity) };
}

export function withRequestAgent<Input extends object>(call: {
  readonly input: Input;
  readonly context: RequestAgentContext;
}): Input & RequestAgentFields {
  return { ...call.input, ...requestAgentForWrite(call.context).fields };
}

export function attributionHeaderRefusal(
  request: Request,
): { readonly message: string; readonly detail: string } | undefined {
  if (refusesConnectionType((name) => request.headers.get(name)))
    return { message: UNKNOWN_TYPE, detail: UNKNOWN_TYPE_DETAIL };
  const identity = requestAgentIdentity(request);
  return identity.kind === 'invalid' ? invalidAgentIdentity(identity.field) : undefined;
}

export function localRequestAgent(
  request: Request,
  effect: 'read' | 'write' = 'write',
): RequestAgentFields {
  if (effect === 'read') return {};
  if (refusesConnectionType((name) => request.headers.get(name)))
    throw new ORPCError('BAD_REQUEST', { message: `${UNKNOWN_TYPE} ${UNKNOWN_TYPE_DETAIL}` });
  const identity = requestAgentIdentity(request);
  if (identity.kind === 'invalid') {
    const invalid = invalidAgentIdentity(identity.field);
    throw new ORPCError('BAD_REQUEST', { message: `${invalid.message} ${invalid.detail}` });
  }
  return requestAgentFields(identity);
}

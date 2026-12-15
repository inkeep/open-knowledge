import {
  CLIENT_CONNECTION_TYPES,
  type ClientConnectionType,
  CONNECTION_TYPE_HEADER,
} from '../client-version.ts';
import { graphemePrefix } from '../utils/grapheme-clip.ts';
import type { PublicApiHeader } from './define.ts';

import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from './session-headers.ts';

export { SESSION_ID_HEADER, SESSION_NAME_HEADER } from './session-headers.ts';

export interface FirstPartyLabel {
  readonly connectionType: ClientConnectionType;
  readonly sessionId?: string;
  readonly sessionName?: string;
}

export function firstPartyHeaders(label: FirstPartyLabel): Record<string, string> {
  return {
    [CONNECTION_TYPE_HEADER]: label.connectionType,
    ...(label.sessionId === undefined ? {} : { [SESSION_ID_HEADER]: label.sessionId }),
    ...(label.sessionName === undefined ? {} : { [SESSION_NAME_HEADER]: label.sessionName }),
  };
}

export const AGENT_CONNECTION_ID_MAX_LENGTH = 64;
export const AGENT_DISPLAY_NAME_MAX_LENGTH = 128;
export const AGENT_CONNECTION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

const OUTSIDE_HEADER_VALUE_CHARACTERS = /[^\t\x20-\x7e\x80-\xff]/;
const OUTSIDE_DISPLAY_NAME_CHARACTERS = /[^\t\x20-\x7e\x80-\uffff]/;

export function isHeaderRepresentable(value: string): boolean {
  return !OUTSIDE_HEADER_VALUE_CHARACTERS.test(value);
}

export type AgentIdentityHeaderValues =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'identified';
      readonly connectionId: string;
      readonly agentName?: string;
    }
  | { readonly kind: 'named'; readonly agentName: string }
  | {
      readonly kind: 'invalid';
      readonly field: typeof SESSION_ID_HEADER | typeof SESSION_NAME_HEADER;
    };

export function normalizeAgentDisplayName(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const normalized = graphemePrefix(
    value.replace(/[<>\r\n]/g, '').trim(),
    AGENT_DISPLAY_NAME_MAX_LENGTH,
  );
  return normalized === '' ? null : normalized;
}

export const MCP_CLIENT_NAME_MAX_CODE_UNITS = 128;

export function normalizeMcpClientName(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const spaced = Array.from(value)
    .map((char) => {
      const code = char.charCodeAt(0);
      return code <= 0x1f || code === 0x7f ? ' ' : char;
    })
    .join('')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = graphemePrefix(spaced, MCP_CLIENT_NAME_MAX_CODE_UNITS).trimEnd();
  return clipped === '' ? null : clipped;
}

export function validateAgentConnectionId(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  return value.length > 0 &&
    value.length <= AGENT_CONNECTION_ID_MAX_LENGTH &&
    AGENT_CONNECTION_ID_PATTERN.test(value)
    ? value
    : null;
}

export function parseAgentIdentityHeaderValues(
  connectionId: string | undefined | null,
  agentName: string | undefined | null,
): AgentIdentityHeaderValues {
  const validatedConnectionId =
    connectionId === undefined || connectionId === null
      ? undefined
      : validateAgentConnectionId(connectionId);
  if (validatedConnectionId === null) return { kind: 'invalid', field: SESSION_ID_HEADER };
  const normalizedAgentName =
    agentName === undefined || agentName === null ? undefined : validDisplayName(agentName);
  if (normalizedAgentName === null) return { kind: 'invalid', field: SESSION_NAME_HEADER };
  if (validatedConnectionId === undefined)
    return normalizedAgentName === undefined
      ? { kind: 'absent' }
      : { kind: 'named', agentName: normalizedAgentName };
  return {
    kind: 'identified',
    connectionId: validatedConnectionId,
    ...(normalizedAgentName === undefined ? {} : { agentName: normalizedAgentName }),
  };
}

function validDisplayName(agentName: string): string | null {
  if (OUTSIDE_DISPLAY_NAME_CHARACTERS.test(agentName)) return null;
  return normalizeAgentDisplayName(agentName);
}

export const CONNECTION_TYPE_PARAMETER: PublicApiHeader = {
  name: CONNECTION_TYPE_HEADER,
  description:
    'How the client connected. Without it, the type is recorded as unknown. An unlisted value gets `400` and writes nothing. A browser session sends `browser` or `desktop`. Cloud records other apps calling its MCP endpoint as Cloud MCP.',
  schema: { enum: [...CLIENT_CONNECTION_TYPES] },
};

function agentIdentityHeaders(
  effect: string,
  connectionType: PublicApiHeader = CONNECTION_TYPE_PARAMETER,
): readonly PublicApiHeader[] {
  return [
    {
      name: SESSION_ID_HEADER,
      description: `Identifies the agent’s connection. Reuse the same ID for each request from that connection. ${effect}`,
      schema: {
        minLength: 1,
        maxLength: AGENT_CONNECTION_ID_MAX_LENGTH,
        pattern: AGENT_CONNECTION_ID_PATTERN.source,
      },
    },
    {
      name: SESSION_NAME_HEADER,
      description: `The agent’s display name. OpenKnowledge trims it to ${AGENT_DISPLAY_NAME_MAX_LENGTH} characters. Use ASCII for consistent display across cloud and local servers.`,
    },
    connectionType,
  ];
}

export const AGENT_IDENTITY_HEADERS = agentIdentityHeaders(
  `Include \`${SESSION_NAME_HEADER}\` to credit the agent. Otherwise, OpenKnowledge credits the signed-in user.`,
);

export const AGENT_EDIT_IDENTITY_HEADERS = agentIdentityHeaders(
  `Include \`${SESSION_NAME_HEADER}\` to group edits under the agent’s name. See [Accounts and brains](#tag/accounts-and-brains) for session rules.`,
);

export const AGENT_LOGGED_IDENTITY_HEADERS = agentIdentityHeaders(
  'The server logs whether an agent made the change. It does not log the agent’s or user’s identity.',
  {
    ...CONNECTION_TYPE_PARAMETER,
    description:
      'Identifies how the client connected to OpenKnowledge. This operation does not record the connection type.',
  },
);

export const NO_CREDIT_SESSION_HEADERS = agentIdentityHeaders(
  'This operation does not credit an agent, but an invalid value returns `400`.',
).filter(({ name }) => name !== CONNECTION_TYPE_PARAMETER.name);

export const AGENT_IDENTITY_HEADERS_DESCRIPTION = `To credit the change to an agent, send \`${SESSION_ID_HEADER}\` and \`${SESSION_NAME_HEADER}\`.`;

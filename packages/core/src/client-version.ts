import { BROWSER_SESSION_CLIENT_ID, CLI_CLIENT_ID, DESKTOP_CLIENT_ID } from './constants/cloud.ts';
import { OK_DESKTOP_TERMINAL_ENV, OK_HOSTED_AGENT_ENV } from './constants/mcp.ts';
import { FRAGMENT_FORMAT_VERSION, PROTOCOL_VERSION } from './protocol-version.ts';

export const CONNECTION_TYPE_ATTRIBUTE = 'ok.connection_type';

export const CLIENT_RUNTIME_VERSION_FALLBACK = '0.0.0-unknown';

export const CLIENT_VERSION_HEADER = {
  protocol: 'openknowledge-client-protocol',
  runtime: 'openknowledge-client-runtime',
} as const;

export const AGENT_CONNECTION_TYPES = [
  'cli',
  'local_mcp',
  'desktop_acp_cli',
  'desktop_acp_mcp',
  'desktop_terminal_cli',
  'desktop_terminal_mcp',
] as const;

export const APP_CONNECTION_TYPES = [...AGENT_CONNECTION_TYPES, 'desktop', 'folder_sync'] as const;

export const BROWSER_CONNECTION_TYPES = ['browser', 'desktop'] as const;

export const CLIENT_CONNECTION_TYPES = [...APP_CONNECTION_TYPES, 'browser'] as const;

export const SERVER_CONNECTION_TYPES = ['cloud_mcp', 'system'] as const;

export type AppConnectionType = (typeof APP_CONNECTION_TYPES)[number];

export type BrowserConnectionType = (typeof BROWSER_CONNECTION_TYPES)[number];

export type ClientConnectionType = (typeof CLIENT_CONNECTION_TYPES)[number];

export type ServerConnectionType = (typeof SERVER_CONNECTION_TYPES)[number];

export type ConnectionType = ClientConnectionType | ServerConnectionType;

export const CONNECTION_TYPE_HEADER = 'openknowledge-connection-type';

export interface ClientVersionInput {
  readonly connectionType: ClientConnectionType;
  readonly runtimeVersion: string;
}

export interface ClientVersionTokenFields {
  readonly clientProtocolVersion: number;
  readonly clientFragmentFormat: number;
  readonly clientRuntimeVersion: string;
  readonly clientConnectionType: ClientConnectionType;
}

export function parseConnectionType(
  value: string | undefined,
): ClientConnectionType | undefined | 'invalid' {
  if (value === undefined) return undefined;
  return CLIENT_CONNECTION_TYPES.find((type) => type === value) ?? 'invalid';
}

export function refusesConnectionType(
  header: (name: string) => string | null | undefined,
): boolean {
  return parseConnectionType(header(CONNECTION_TYPE_HEADER) ?? undefined) === 'invalid';
}

export function isAgentConnectionType(
  value: string | undefined,
): value is (typeof AGENT_CONNECTION_TYPES)[number] {
  return AGENT_CONNECTION_TYPES.some((type) => type === value);
}

export function isAppConnectionType(value: string | undefined): value is AppConnectionType {
  return APP_CONNECTION_TYPES.some((type) => type === value);
}

export function isBrowserConnectionType(value: string | undefined): value is BrowserConnectionType {
  return BROWSER_CONNECTION_TYPES.some((type) => type === value);
}

export function isDesktopChatConnection(value: string | undefined): boolean {
  return value === 'desktop_acp_mcp' || value === 'desktop_acp_cli';
}

export function agentConnectionType(
  env: Readonly<Record<string, string | undefined>>,
  door: 'mcp' | 'cli',
): ClientConnectionType {
  if (env[OK_HOSTED_AGENT_ENV] === '1')
    return door === 'cli' ? 'desktop_acp_cli' : 'desktop_acp_mcp';
  if (env[OK_DESKTOP_TERMINAL_ENV] === '1')
    return door === 'cli' ? 'desktop_terminal_cli' : 'desktop_terminal_mcp';
  return door === 'cli' ? 'cli' : 'local_mcp';
}

export type ConnectionTypeReading = ClientConnectionType | 'unknown' | undefined;

export function readConnectionType(value: string | undefined): ConnectionTypeReading {
  if (value === undefined || value.length === 0) return undefined;
  const parsed = parseConnectionType(value);
  return parsed === 'invalid' || parsed === undefined ? 'unknown' : parsed;
}

export function appScreenConnectionType(hasDesktopBridge: boolean): BrowserConnectionType {
  return hasDesktopBridge ? 'desktop' : 'browser';
}

export function clientVersionHeaders({
  connectionType,
  runtimeVersion,
}: ClientVersionInput): Record<string, string> {
  return {
    ...clientRuntimeHeaders(runtimeVersion),
    [CONNECTION_TYPE_HEADER]: connectionType,
  };
}

export function clientVersionTokenFields({
  connectionType,
  runtimeVersion,
}: ClientVersionInput): ClientVersionTokenFields {
  return {
    clientProtocolVersion: PROTOCOL_VERSION,
    clientFragmentFormat: FRAGMENT_FORMAT_VERSION,
    clientRuntimeVersion: runtimeVersion,
    clientConnectionType: connectionType,
  };
}

export function clientRuntimeHeaders(runtimeVersion: string): Record<string, string> {
  return {
    [CLIENT_VERSION_HEADER.protocol]: String(PROTOCOL_VERSION),
    [CLIENT_VERSION_HEADER.runtime]: runtimeVersion,
  };
}

export interface ConnectionTypeCaller {
  readonly id: string;
  readonly via?: 'cloud_mcp';
  readonly firstParty?: true;
}

export interface ConnectionTypeRefusal {
  readonly kind: 'refused';
  readonly reason: 'connection_type';
  readonly detail: string;
}

const OUR_CLIENT_IDS: ReadonlySet<string> = new Set([CLI_CLIENT_ID, DESKTOP_CLIENT_ID]);

export function resolveConnectionType({
  client,
  headers,
}: {
  readonly client: ConnectionTypeCaller | undefined;
  readonly headers: Readonly<Record<string, string | undefined>>;
}): ConnectionType | undefined | ConnectionTypeRefusal {
  const sent = headers[CONNECTION_TYPE_HEADER];
  if (client?.id === BROWSER_SESSION_CLIENT_ID)
    return sent === undefined || isBrowserConnectionType(sent)
      ? sent
      : connectionTypeRefused(
          `A browser session sends one of ${BROWSER_CONNECTION_TYPES.join(', ')}.`,
        );
  if (client?.via === 'cloud_mcp' && client.firstParty !== true && !OUR_CLIENT_IDS.has(client.id))
    return 'cloud_mcp';
  if (client === undefined && isBrowserConnectionType(sent)) return sent;
  return sent === undefined || isAppConnectionType(sent)
    ? sent
    : connectionTypeRefused(`Send one of ${APP_CONNECTION_TYPES.join(', ')}.`);
}

function connectionTypeRefused(detail: string): ConnectionTypeRefusal {
  return {
    kind: 'refused',
    reason: 'connection_type',
    detail: `${CONNECTION_TYPE_HEADER} has a value that is not allowed here. ${detail}`,
  };
}

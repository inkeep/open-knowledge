import { currentMcpServerName, DESKTOP_PRODUCTS } from './product.ts';

export const READ_DOCUMENT_HISTORY_DEPTH = 5;

export const GREP_MAX_RESULTS = 50;

export const MCP_SERVER_NAME = DESKTOP_PRODUCTS.stable.mcpServerName;
export { currentMcpServerName };

export const LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS = 'openknowledge-local';

export const HOSTED_CLOUD_MCP_SERVER_NAME = 'openknowledge-cloud-hosted';

export const RETIRED_IN_APP_MCP_SERVER_NAMES = [
  'open-knowledge-local',
  'open-knowledge-cloud-hosted',
] as const;

export const SERVER_UNREACHABLE_ERROR_PREFIX = 'Server unreachable:';

export const SERVER_TIMEOUT_ERROR_PREFIX = 'Server timed out:';

export const OPEN_KNOWLEDGE_MCP_TOOLS = [
  'exec',
  'search',
  'history',
  'links',
  'skills',
  'palette',
  'preview_url',
  'write',
  'edit',
  'delete',
  'move',
  'install',
  'import',
  'restore_version',
] as const;

export type OpenKnowledgeMcpTool = (typeof OPEN_KNOWLEDGE_MCP_TOOLS)[number];

export const OPEN_KNOWLEDGE_MCP_WRITE_TOOLS = [
  'write',
  'edit',
  'delete',
  'move',
  'install',
  'import',
  'restore_version',
] as const satisfies ReadonlyArray<OpenKnowledgeMcpTool>;

export const OK_HOSTED_AGENT_ENV = 'OPENKNOWLEDGE_HOSTED_AGENT';
export const OK_THREAD_ID_ENV = 'OPENKNOWLEDGE_THREAD_ID';
export const OK_CONNECTION_ID_ENV = 'OK_CONNECTION_ID';
export const OK_AGENT_NAME_ENV = 'OK_AGENT_NAME';
export const BRAIN_NAME_PIN_ENV = ['OK_BRAIN', 'OK_PROJECT'] as const;
export const BRAIN_ID_PIN_ENV = ['OK_BRAIN_ID', 'OK_PROJECT_ID'] as const;
export const BRAIN_PIN_ENV_NAMES = [...BRAIN_NAME_PIN_ENV, ...BRAIN_ID_PIN_ENV] as const;

export const OK_DESKTOP_TERMINAL_ENV = 'OPENKNOWLEDGE_DESKTOP_TERMINAL';

export function resolveIsHostedAgent(env: Record<string, string | undefined>): boolean {
  return env[OK_DESKTOP_TERMINAL_ENV] === '1' || env[OK_HOSTED_AGENT_ENV] === '1';
}

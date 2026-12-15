import {
  HOSTED_CLOUD_MCP_SERVER_NAME,
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
  OPEN_KNOWLEDGE_MCP_TOOLS,
  type OpenKnowledgeMcpTool,
  RETIRED_IN_APP_MCP_SERVER_NAMES,
} from '../constants/mcp.ts';
import { DESKTOP_PRODUCTS } from '../constants/product.ts';

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringField(obj: Record<string, unknown>, key: string): string | null {
  const value = obj[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

export interface UnwrappedMcpInput {
  args: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inputArguments(input: Record<string, unknown>): Record<string, unknown> | null {
  if (input.arguments === undefined) return input;
  if (typeof input.arguments !== 'string') {
    return isPlainObject(input.arguments) ? input.arguments : null;
  }
  try {
    const parsed: unknown = JSON.parse(input.arguments);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function unwrapMcpInput(rawInput: unknown): UnwrappedMcpInput | null {
  if (typeof rawInput !== 'object' || rawInput === null) return null;
  const input = rawInput as Record<string, unknown>;
  return { args: inputArguments(input) ?? input };
}

export interface OpenKnowledgeToolCall {
  tool: OpenKnowledgeMcpTool;
  args: Record<string, unknown>;
}

export interface AcpToolIdentity {
  readonly name: string;
  readonly server: string | null;
  readonly tool: string;
}

export interface AcpToolCallEvidence {
  readonly _meta?: unknown;
  readonly rawInput?: unknown;
}

export const CODEX_AGENT_ID = 'codex-acp';

const MCP_TOOL_NAME_PREFIX = 'mcp__';

const MCP_TOOL_NAME_SEPARATOR = '__';

const OPEN_KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set(OPEN_KNOWLEDGE_MCP_TOOLS);

const OPEN_KNOWLEDGE_SERVERS: ReadonlySet<string> = new Set([
  ...Object.values(DESKTOP_PRODUCTS).flatMap((product) => [
    product.mcpServerName,
    ...product.retiredMcpServerNames,
  ]),
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
  HOSTED_CLOUD_MCP_SERVER_NAME,
  ...RETIRED_IN_APP_MCP_SERVER_NAMES,
]);

function splitsBackFromName(server: string): boolean {
  return !server.includes(MCP_TOOL_NAME_SEPARATOR) && !server.endsWith('_');
}

function claudeCodeToolName(call: AcpToolCallEvidence): string | null {
  return stringField(asRecord(asRecord(call._meta).claudeCode), 'toolName');
}

function claudeToolIdentity(toolName: string, server: string | null): AcpToolIdentity | null {
  if (server !== null && !splitsBackFromName(server)) return null;
  if (server === null) {
    return toolName.startsWith(MCP_TOOL_NAME_PREFIX)
      ? null
      : { name: toolName, server: null, tool: toolName };
  }
  const prefix = `${MCP_TOOL_NAME_PREFIX}${server}${MCP_TOOL_NAME_SEPARATOR}`;
  if (!toolName.startsWith(prefix) || toolName.length === prefix.length) return null;
  return { name: toolName, server, tool: toolName.slice(prefix.length) };
}

export function acpToolIdentity(
  agentId: string | null,
  call: AcpToolCallEvidence,
): AcpToolIdentity | null {
  const claudeTool = claudeCodeToolName(call);
  if (claudeTool !== null) {
    const mcpServer = asRecord(asRecord(asRecord(call._meta).claudeCode).mcpServer);
    return claudeToolIdentity(claudeTool, stringField(mcpServer, 'name'));
  }
  if (agentId !== CODEX_AGENT_ID || shellCommandFromRawInput(call.rawInput) !== null) return null;
  const input = asRecord(call.rawInput);
  const server = stringField(input, 'server');
  const tool = stringField(input, 'tool');
  if (server === null || tool === null || !splitsBackFromName(server)) return null;
  return {
    name: `${MCP_TOOL_NAME_PREFIX}${server}${MCP_TOOL_NAME_SEPARATOR}${tool}`,
    server,
    tool,
  };
}

const CLAUDE_MCP_TOOL_NAME = /^mcp__(.+?)__(.+)$/;

export function claudeMcpToolParts(toolName: string): { server: string; tool: string } | null {
  const [, server, tool] = CLAUDE_MCP_TOOL_NAME.exec(toolName) ?? [];
  return server === undefined || tool === undefined ? null : { server, tool };
}

export function acpReportedToolIdentity(
  agentId: string | null,
  call: AcpToolCallEvidence,
): AcpToolIdentity | null {
  const identity = acpToolIdentity(agentId, call);
  if (identity !== null) return identity;
  const claudeTool = claudeCodeToolName(call);
  if (claudeTool === null) return null;
  const mcp = claudeMcpToolParts(claudeTool);
  return mcp === null ? null : { name: claudeTool, ...mcp };
}

export function openKnowledgeServerTool(identity: AcpToolIdentity | null): string | null {
  return identity?.server != null && OPEN_KNOWLEDGE_SERVERS.has(identity.server)
    ? identity.tool
    : null;
}

function isOpenKnowledgeTool(candidate: string | null): candidate is OpenKnowledgeMcpTool {
  return candidate !== null && OPEN_KNOWLEDGE_TOOLS.has(candidate);
}

export function openKnowledgeToolName(
  identity: AcpToolIdentity | null,
): OpenKnowledgeMcpTool | null {
  const tool = openKnowledgeServerTool(identity);
  return isOpenKnowledgeTool(tool) ? tool : null;
}

export function identifyOpenKnowledgeToolCall(
  identity: AcpToolIdentity | null,
  rawInput: unknown,
): OpenKnowledgeToolCall | null {
  const tool = openKnowledgeToolName(identity);
  if (tool === null) return null;
  return { tool, args: unwrapMcpInput(rawInput)?.args ?? {} };
}

const POSIX_SHELL = /^(?:\/bin\/|\/usr\/bin\/|\/usr\/local\/bin\/)?(?:ba|da|z)?sh$/;

const PLAIN_ARGUMENT = /^[\w@%+=:,./-]+$/;

const HAS_TEXT = /[^ \t\n]/;

export function shellCommandFromRawInput(rawInput: unknown): string | null {
  const value = asRecord(rawInput).command;
  const command = Array.isArray(value) ? commandFromArgv(value) : value;
  return typeof command === 'string' && HAS_TEXT.test(command) ? command : null;
}

function commandFromArgv(argv: readonly unknown[]): string | null {
  if (argv.length === 0 || !argv.every((part): part is string => typeof part === 'string')) {
    return null;
  }
  const [shell = '', flag, script = ''] = argv;
  if (argv.length === 3 && POSIX_SHELL.test(shell) && (flag === '-c' || flag === '-lc')) {
    return script;
  }
  return argv.map(quoteArgument).join(' ');
}

function quoteArgument(argument: string): string {
  return PLAIN_ARGUMENT.test(argument) ? argument : `'${argument.replaceAll("'", `'\\''`)}'`;
}

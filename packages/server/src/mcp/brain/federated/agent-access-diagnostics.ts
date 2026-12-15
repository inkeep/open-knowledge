import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { getLogger } from '../../../runtime-logger.ts';
import { currentErrorCode } from '../shared/previous-names.ts';

export type AgentAccessRoute = 'cloud-mcp' | 'local-mcp';

export type AgentAccessCategory =
  | 'ok'
  | 'sign-in-required'
  | 'update-required'
  | 'denied'
  | 'unavailable'
  | 'target-unresolved'
  | 'partial-discovery'
  | 'uncertain-write'
  | 'other-error';

const CATEGORY_BY_CODE: Readonly<Record<string, AgentAccessCategory>> = {
  'cloud-sign-in-required': 'sign-in-required',
  'cloud-cli-sign-in-required': 'sign-in-required',
  'cloud-sign-in-refused': 'sign-in-required',
  'sign-in-refused': 'sign-in-required',
  'connection-unauthorized': 'sign-in-required',
  'token-invalid': 'sign-in-required',
  'client-outdated': 'update-required',
  'local-connection-blocked': 'denied',
  'api-blocked': 'denied',
  'cloud-token-permission-denied': 'denied',
  forbidden: 'denied',
  'path-not-allowed': 'denied',
  'outside-brain': 'denied',
  'origin-refused': 'denied',
  'brain-unavailable': 'unavailable',
  'identity-unavailable': 'unavailable',
  'cloud-cli-auth-unavailable': 'unavailable',
  'cloud-unavailable': 'unavailable',
  'cloud-offline': 'unavailable',
  'cloud-unreachable': 'unavailable',
  'api-unavailable': 'unavailable',
  'api-unreachable': 'unavailable',
  'api-timeout': 'unavailable',
  'api-overloaded': 'unavailable',
  'rate-limited': 'unavailable',
  'api-not-sent': 'unavailable',
  'gateway-unavailable': 'unavailable',
  'local-host-unavailable': 'unavailable',
  'local-brains-unavailable': 'unavailable',
  'brains-unavailable': 'unavailable',
  'mcp-start-failed': 'unavailable',
  'brain-overloaded': 'unavailable',
  'brain-busy': 'unavailable',
  'brain-open-failed': 'unavailable',
  'folder-check-unavailable': 'unavailable',
  'unknown-brain': 'target-unresolved',
  'ambiguous-brain': 'target-unresolved',
  'brain-required': 'target-unresolved',
  'cloud-brain-required': 'target-unresolved',
  'local-request-interrupted': 'uncertain-write',
};

const CODE_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const TOOL_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export function agentAccessCategory(code: string): AgentAccessCategory | undefined {
  return CATEGORY_BY_CODE[currentErrorCode(code)];
}

const NOTHING_SENT_CODES: ReadonlySet<string> = new Set(['api-not-sent', 'mcp-start-failed']);

export function agentAccessNothingSent(code: string): boolean {
  return NOTHING_SENT_CODES.has(code);
}

export interface AgentAccessOutcome {
  readonly category: AgentAccessCategory;
  readonly code?: string;
  readonly retryable?: boolean;
}

export function agentAccessOutcome(result: unknown): AgentAccessOutcome {
  const structured = (result as CallToolResult | undefined)?.structuredContent as
    | { error?: { code?: unknown; retryable?: unknown }; notices?: unknown }
    | undefined;
  const error = structured?.error;
  if (error !== undefined && error !== null) {
    const code =
      typeof error.code === 'string' && CODE_PATTERN.test(error.code)
        ? currentErrorCode(error.code)
        : 'unrecognized';
    return {
      category: agentAccessCategory(code) ?? 'other-error',
      code,
      ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
    };
  }
  if ((result as CallToolResult | undefined)?.isError === true) return { category: 'other-error' };
  if (Array.isArray(structured?.notices) && structured.notices.length > 0)
    return { category: 'partial-discovery' };
  return { category: 'ok' };
}

type CallHandler = (request: never, context: never) => unknown;

const log = getLogger('mcp:agent-access');

export function observeToolCalls(mcp: McpServer, route: AgentAccessRoute): McpServer {
  const lookup = (mcp.server as unknown as { _getRequestHandler?: unknown })._getRequestHandler;
  const local =
    typeof lookup === 'function'
      ? (lookup.call(mcp.server, 'tools/call') as CallHandler | undefined)
      : undefined;
  if (!local) return mcp;
  mcp.server.removeRequestHandler('tools/call');
  mcp.server.setRequestHandler('tools/call', async (request, context) => {
    const params = (request as { params?: { name?: unknown } }).params;
    const tool = params?.name;
    const result = await local(request as never, context as never);
    log.info(
      {
        event: 'agent-access.call',
        route,
        tool: typeof tool === 'string' && TOOL_PATTERN.test(tool) ? tool : 'unrecognized',
        ...agentAccessOutcome(result),
      },
      'agent tool call',
    );
    return result as never;
  });
  return mcp;
}

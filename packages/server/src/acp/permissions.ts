import { asRecord, CODEX_AGENT_ID } from '@inkeep/openknowledge-core/acp/tool-call-input';

export interface ToolCallEvidence {
  readonly title?: string | null;
  readonly rawInput?: unknown;
  readonly _meta?: unknown;
}

export function isCodexMcpApproval(
  agentId: string,
  call: Pick<ToolCallEvidence, '_meta'>,
  requestMeta: unknown,
): boolean {
  return (
    agentId === CODEX_AGENT_ID &&
    (asRecord(requestMeta)?.is_mcp_tool_approval === true ||
      asRecord(call._meta)?.is_mcp_tool_call === true)
  );
}

const SANDBOX_ESCALATING_AGENTS: ReadonlySet<string> = new Set(['codex-acp']);

export function sandboxEscalatingAgent(agentId: string): boolean {
  return SANDBOX_ESCALATING_AGENTS.has(agentId);
}

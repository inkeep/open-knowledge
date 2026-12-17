import {
  blockedAppConnectionMessage,
  isSandboxBlockedError,
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
  someErrorCause,
  unsafeSignInSocketMessage,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  type CallToolResult,
  HOST_ENDING_CODE,
  toolError,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import type { GatewayStart } from '../background-host/host/gateway-client.ts';
import { type AgentEnvironment, resolveAgentIdentity } from './identity.ts';
import { brainCliProduct } from './running-product.ts';

export const BLOCKED_CONNECTION_MESSAGE = blockedAppConnectionMessage('ran');

export const COMMANDS_THAT_KEEP_ASKING: readonly string[] = ['skills'];

export function sandboxRemedyCommands(): readonly string[] {
  return brainToolDefinitions()
    .map(({ name }) => name)
    .filter((name) => !COMMANDS_THAT_KEEP_ASKING.includes(name));
}

function hostSandboxRemedy(agentName: string | undefined): string | undefined {
  const command = brainCliProduct().cliCommandName;
  const names = sandboxRemedyCommands();
  switch (agentName) {
    case 'claude-code':
      return `In Claude Code, approve running it outside the sandbox, or add these entries to sandbox.excludedCommands in your Claude Code settings: ${names.map((name) => `"${command} ${name}:*"`).join(', ')}. Run the command without redirects so an entry matches. ${COMMANDS_THAT_KEEP_ASKING.join(', ')} is left out so skill imports keep asking.`;
    case 'codex':
      return `If Codex offers to rerun it outside the sandbox, approve it. If it does not, add prefix_rule(pattern = ["${command}", [${names.map((name) => `"${name}"`).join(', ')}]], decision = "allow") to a file under ~/.codex/rules/. ${COMMANDS_THAT_KEEP_ASKING.join(', ')} is left out so skill imports keep asking.`;
    case 'cursor':
      return 'In Cursor, approve running it outside the sandbox when Cursor asks.';
    default:
      return undefined;
  }
}

const BLOCKED_CLOUD_CONNECTION_MESSAGE =
  "The connection to OpenKnowledge Cloud was blocked, so nothing ran. An agent sandbox that does not allow the Cloud server is the usual cause. Allow this command to run outside the agent's sandbox, then retry.";

export const BLOCKED_STATUS_MESSAGE =
  "The connection to the OpenKnowledge app was denied, so status could not read the app's sign-in. An agent sandbox that blocks local connections is the usual cause; the app may still be signed in. Allow this command to run outside the agent's sandbox, then check again.";

export function blockedConnectionMessage(
  env: AgentEnvironment = process.env,
  target: 'app' | 'cloud' = 'app',
  base = target === 'cloud' ? BLOCKED_CLOUD_CONNECTION_MESSAGE : BLOCKED_CONNECTION_MESSAGE,
): string {
  const reopen =
    target === 'app' &&
    env[LOOPBACK_VIA_SANDBOX_PROXY_ENV] === LOOPBACK_VIA_SANDBOX_PROXY_MODES.claude
      ? `This chat was started by ${brainCliProduct().productName}: reopen it first, which lets its sandbox reach the background app again.`
      : undefined;
  const remedy = hostSandboxRemedy(resolveAgentIdentity(env, 'cli').agentName);
  return [base, reopen, remedy].filter((part) => part !== undefined).join(' ');
}

function connectionErrorIn(error: unknown, codes: readonly string[]): boolean {
  return someErrorCause(error, (cause) => {
    const code = (cause as NodeJS.ErrnoException).code;
    return code !== undefined && codes.includes(code);
  });
}

export const BLOCKED_SIGN_IN_MESSAGE =
  "The OpenKnowledge MCP server could not connect to the OpenKnowledge app's sign-in socket (permission denied), so nothing ran. The agent host runs this MCP server where local connections are denied; let it reach the app in the host's MCP or sandbox settings.";

export const UNSAFE_SIGN_IN_SOCKET_MESSAGE = unsafeSignInSocketMessage('ran');

export function refusedConnection(error: unknown): boolean {
  return connectionErrorIn(error, ['ECONNREFUSED', HOST_ENDING_CODE]);
}

export function blockedConnection(error: unknown): boolean {
  return isSandboxBlockedError(error);
}

export function blockedConnectionError(
  env?: AgentEnvironment,
  target: 'app' | 'cloud' = 'app',
): CallToolResult {
  return toolError('local-connection-blocked', blockedConnectionMessage(env, target), false);
}

export function blockedRelayError(): CallToolResult {
  return toolError(
    'local-connection-blocked',
    "The OpenKnowledge MCP server could not connect to the OpenKnowledge app (permission denied), so nothing ran. The agent host runs this MCP server where local connections are blocked; let it reach the app in the host's MCP or sandbox settings, then retry.",
    false,
  );
}

export class GatewayRefusedError extends Error {
  readonly refusal: Extract<GatewayStart, { kind: 'failed' }>;
  constructor(refusal: Extract<GatewayStart, { kind: 'failed' }>) {
    super(refusal.cause);
    this.refusal = refusal;
  }
}

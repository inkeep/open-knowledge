import {
  CLIENT_INFO_META_KEY,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { ResolvedClient, ResolvedPrincipal } from '../../../identity/principal-resolver.ts';
import type { RunClientInfo } from '../../../identity/run-binding.ts';
import { type BrainNameSource, resolveBrain } from './brain.ts';
import type { ToolError } from './schemas.ts';

type ToolActionRefusal = (error: unknown) => ToolError | undefined;

export interface RunScope {
  readonly mapActionRefusal?: ToolActionRefusal;
  readonly project?: BrainNameSource;
}

const scopes = new WeakMap<Request, RunScope>();

const envelopeSchema = z.object({
  [CLIENT_INFO_META_KEY]: z
    .object({ name: z.string().optional(), version: z.string().optional() })
    .optional(),
  [PROTOCOL_VERSION_META_KEY]: z.string().optional(),
});

export interface AgentRunIdentity {
  readonly principal: ResolvedPrincipal;
  readonly client?: ResolvedClient;
}

export function setRunScope(request: Request, scope: RunScope): void {
  scopes.set(request, scope);
}

export function runScope(request: Request): RunScope | undefined {
  return scopes.get(request);
}

export function clearRunScope(request: Request): void {
  scopes.delete(request);
}

export function requestSignal(context: ServerContext, lifetime: AbortSignal): AbortSignal {
  return AbortSignal.any([context.mcpReq.signal, lifetime]);
}

export function requestClientInfo(
  context: ServerContext,
  legacyServer?: McpServer,
): RunClientInfo | undefined {
  const parsed = envelopeSchema.safeParse(context.mcpReq.envelope ?? {});
  if (!parsed.success) return undefined;
  const protocolVersion = parsed.data[PROTOCOL_VERSION_META_KEY];
  if (protocolVersion === undefined && legacyServer !== undefined) {
    // oxlint-disable-next-line typescript/no-deprecated -- legacy MCP carries client identity in its handshake, not the modern per-request envelope.
    const client = legacyServer.server.getClientVersion();
    if (client) return { name: client.name, version: client.version };
  }
  if (context.mcpReq.envelope === undefined) return undefined;
  return { ...parsed.data[CLIENT_INFO_META_KEY] };
}

export async function toolBrainRefusal(
  context: ServerContext | undefined,
  project: string | undefined,
): Promise<ToolError | undefined> {
  if (project === undefined) return undefined;
  const request = context?.http?.req;
  const scope = request === undefined ? undefined : scopes.get(request);
  const named = typeof scope?.project === 'function' ? await scope.project() : scope?.project;
  const resolved = resolveBrain(project, named ? [named] : []);
  return resolved.ok ? undefined : resolved.error;
}

export function toolActionRefusal(
  context: ServerContext | undefined,
  error: unknown,
): ToolError | undefined {
  const request = context?.http?.req;
  return request ? scopes.get(request)?.mapActionRefusal?.(error) : undefined;
}

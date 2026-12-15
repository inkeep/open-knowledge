import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { normalizeMcpClientName } from '@inkeep/openknowledge-core/public-api';
import type { RunClientInfo } from '../../../identity/run-binding.ts';

export const LEGACY_SESSION_HEADER = 'mcp-session-id';

const SESSION_PREFIX = 'okc1';
const MAX_SESSION_ID_LENGTH = 1024;

function field(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return normalizeMcpClientName(value) ?? undefined;
}

function clientOf(value: unknown): RunClientInfo | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const name = field((value as { name?: unknown }).name);
  if (name === undefined) return undefined;
  const version = field((value as { version?: unknown }).version);
  return version === undefined ? { name } : { name, version };
}

function initializeClient(body: unknown): RunClientInfo | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method !== 'initialize' || typeof params !== 'object' || params === null) return undefined;
  return clientOf((params as { clientInfo?: unknown }).clientInfo);
}

export function handshakeClientOf(sessionId: string | null): RunClientInfo | undefined {
  if (sessionId === null || sessionId.length > MAX_SESSION_ID_LENGTH) return undefined;
  const [prefix, payload, nonce, ...rest] = sessionId.split('.');
  if (prefix !== SESSION_PREFIX || payload === undefined || nonce === undefined || rest.length > 0)
    return undefined;
  try {
    return clientOf(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    return undefined;
  }
}

function issuedSessionId(client: RunClientInfo): string | undefined {
  const nonce = randomUUID().replaceAll('-', '');
  for (const carried of [client, { name: client.name }]) {
    const payload = Buffer.from(JSON.stringify(carried), 'utf8').toString('base64url');
    const sessionId = `${SESSION_PREFIX}.${payload}.${nonce}`;
    if (sessionId.length <= MAX_SESSION_ID_LENGTH) return sessionId;
  }
  return undefined;
}

export function withHandshakeSession(body: unknown, response: Response): Response {
  const client = initializeClient(body);
  if (client === undefined || !response.ok || response.headers.has(LEGACY_SESSION_HEADER))
    return response;
  const sessionId = issuedSessionId(client);
  if (sessionId === undefined) return response;
  const headers = new Headers(response.headers);
  headers.set(LEGACY_SESSION_HEADER, sessionId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

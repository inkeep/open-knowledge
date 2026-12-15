import type { Readable, Writable } from 'node:stream';
import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
  clientRuntimeHeaders,
} from '@inkeep/openknowledge-core';
import { MCP_SESSION_ID_HEADER, RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { JSONRPCMessage, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { createCappedStdioTransport } from '../shared/stdin-message-cap.ts';

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
interface ShimTransport {
  onerror: ((err: Error) => void) | undefined;
  onclose: (() => void) | undefined;
  onmessage: ((msg: JSONRPCMessage) => void) | undefined;
  setProtocolVersion?: (version: string) => void;
  start(): Promise<void>;
  close(): Promise<void>;
  send(msg: JSONRPCMessage): Promise<void>;
}

function makeFetchWithTimeout(
  timeoutMs: number,
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return (url, init) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
      return globalThis.fetch(url as URL, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error(`MCP request timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    const signal =
      init?.signal instanceof AbortSignal
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal;
    return globalThis.fetch(url as URL, { ...init, signal }).finally(() => clearTimeout(timer));
  };
}

interface BridgeStdioToHttpMcpOptions {
  stderr?: NodeJS.WritableStream;
  stdin?: Readable;
  stdout?: Writable;
  requestTimeoutMs?: number;
  connectionId?: string;
  onclose?: () => void;
  createStdioTransport?: (
    stdin: Readable | undefined,
    stdout: Writable | undefined,
  ) => ShimTransport;
  createHttpTransport?: (url: URL) => ShimTransport;
}

function requestIdOf(message: JSONRPCMessage): RequestId | undefined {
  if (message && typeof message === 'object' && 'method' in message && 'id' in message) {
    return message.id;
  }
  return undefined;
}

function maybeProtocolVersion(message: JSONRPCMessage): string | undefined {
  if (!message || typeof message !== 'object' || !('result' in message)) return undefined;
  const result = message.result;
  if (!result || typeof result !== 'object' || !('protocolVersion' in result)) return undefined;
  const version = result.protocolVersion;
  return typeof version === 'string' ? version : undefined;
}

function toErrorResponse(id: RequestId, err: unknown): JSONRPCMessage {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32000,
      message: err instanceof Error ? err.message : String(err),
    },
  };
}

export async function bridgeStdioToHttpMcp(
  endpointUrl: string,
  opts: BridgeStdioToHttpMcpOptions = {},
): Promise<{ close: () => Promise<void> }> {
  const stderr = opts.stderr ?? process.stderr;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const stdio: ShimTransport = opts.createStdioTransport
    ? opts.createStdioTransport(opts.stdin, opts.stdout)
    : (createCappedStdioTransport(opts.stdin ?? process.stdin, opts.stdout, (line) =>
        stderr.write(`[mcp-shim] ${line}\n`),
      ) as unknown as ShimTransport);

  const http: ShimTransport = opts.createHttpTransport
    ? opts.createHttpTransport(new URL(endpointUrl))
    : (new StreamableHTTPClientTransport(new URL(endpointUrl), {
        fetch: makeFetchWithTimeout(requestTimeoutMs),
        requestInit: {
          headers: {
            ...clientRuntimeHeaders(RUNTIME_VERSION),
            [CONNECTION_TYPE_HEADER]: agentConnectionType(process.env, 'mcp'),
            ...(opts.connectionId !== undefined
              ? { [MCP_SESSION_ID_HEADER]: opts.connectionId }
              : {}),
          },
        },
      }) as unknown as ShimTransport);

  let closed = false;

  const closeBoth = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    opts.onclose?.();
    await Promise.allSettled([stdio.close(), http.close()]);
  };

  stdio.onerror = (err) => {
    stderr.write(`[mcp-shim] stdio error: ${err.message}\n`);
  };
  http.onerror = (err) => {
    stderr.write(`[mcp-shim] HTTP transport error: ${err.message}\n`);
  };
  stdio.onclose = () => {
    void closeBoth();
  };
  http.onclose = () => {
    void closeBoth();
  };

  let forwardQueue = Promise.resolve();
  stdio.onmessage = (message) => {
    forwardQueue = forwardQueue
      .then(async () => {
        try {
          await http.send(message);
        } catch (err) {
          const id = requestIdOf(message);
          if (id === undefined) {
            stderr.write(
              `[mcp-shim] failed to forward stdio notification: ${err instanceof Error ? err.message : String(err)}\n`,
            );
            return;
          }
          await stdio.send(toErrorResponse(id, err)).catch((sendErr) => {
            stderr.write(
              `[mcp-shim] failed to write stdio error response: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}\n`,
            );
          });
        }
      })
      .catch((err) => {
        stderr.write(
          `[mcp-shim] unexpected stdio forwarding failure: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
  };

  http.onmessage = (message) => {
    const protocolVersion = maybeProtocolVersion(message);
    if (protocolVersion) http.setProtocolVersion?.(protocolVersion);
    void stdio.send(message).catch((err) => {
      stderr.write(
        `[mcp-shim] failed to write stdio response: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
  };

  try {
    await http.start();
    await stdio.start();
  } catch (err) {
    await closeBoth();
    throw err;
  }

  return { close: closeBoth };
}

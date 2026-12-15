import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';

const CLOUD_APP_NAME = 'OpenKnowledge Cloud';

export function installFakeCloudApp(home: string, cliEntry: string): string {
  const bin = join(
    home,
    'Applications',
    `${CLOUD_APP_NAME}.app`,
    'Contents',
    'Resources',
    'cli',
    'bin',
  );
  mkdirSync(bin, { recursive: true });
  const wrapper = join(bin, 'ok.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${cliEntry}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

export interface HarnessEntry {
  readonly command: string;
  readonly args: readonly string[];
}

export interface HarnessSession {
  readonly client: Client;
  readonly pid: number | null;
  readonly initializeMs: number;
  readonly toolsListMs: number;
  readonly toolsListResolvedMs: number;
  readonly toolNames: readonly string[];
  call(name: string, args?: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

export async function startHarnessSession(
  entry: HarnessEntry,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly onToolListChanged?: () => void;
    readonly onStderr?: (text: string) => void;
  },
): Promise<HarnessSession> {
  const transport = new StdioClientTransport({
    command: entry.command,
    args: [...entry.args],
    cwd: options.cwd,
    env: options.env,
    stderr: options.onStderr ? 'pipe' : 'ignore',
  });
  transport.stderr?.on('data', (chunk: Buffer) => options.onStderr?.(chunk.toString('utf8')));
  const client = new Client({ name: 'harness-simulator', version: '1.0.0' });
  if (options.onToolListChanged) {
    const { ToolListChangedNotificationSchema } = await import(
      '@modelcontextprotocol/sdk/types.js'
    );
    client.setNotificationHandler(ToolListChangedNotificationSchema, () =>
      options.onToolListChanged?.(),
    );
  }
  let listRequestId: RequestId | undefined;
  let listReceivedAt: number | undefined;
  const send = transport.send.bind(transport);
  transport.send = (message) => {
    if ('method' in message && message.method === 'tools/list' && 'id' in message) {
      listRequestId = message.id;
      listReceivedAt = undefined;
    }
    return send(message);
  };
  const onMessage = transport.onmessage;
  transport.onmessage = (message) => {
    if ('result' in message && message.id === listRequestId) {
      listReceivedAt = performance.now();
      listRequestId = undefined;
    }
    onMessage?.(message);
  };
  const started = performance.now();
  try {
    await client.connect(transport);
    const initializeMs = performance.now() - started;
    const toolNames: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let toolsListResolvedMs: number;
    do {
      const page = await client.listTools(cursor === undefined ? undefined : { cursor });
      toolsListResolvedMs = performance.now() - started;
      toolNames.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) throw new Error('tools/list repeated a pagination cursor');
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
    if (listReceivedAt === undefined) throw new Error('Missing startup tools/list response');
    transport.send = send;
    return {
      client,
      pid: transport.pid,
      initializeMs,
      toolsListMs: listReceivedAt - started,
      toolsListResolvedMs,
      toolNames,
      async call(name, args = {}) {
        const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js');
        return JSON.stringify(
          await client.request(
            { method: 'tools/call', params: { name, arguments: args } },
            CallToolResultSchema,
          ),
        );
      },
      close: () => client.close(),
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

export async function directUrlCall(
  url: string,
  token: string | null,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'local_mcp',
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }),
  });
  return { status: response.status, text: await response.text() };
}

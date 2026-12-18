import { PassThrough } from 'node:stream';
import { MAX_MCP_REQUEST_BYTES } from '@inkeep/openknowledge-server/brain-mcp-request-body';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { bridgeStdioToHttpMcp } from './stdio-http-bridge.ts';

interface FakeTransport {
  onerror: ((err: Error) => void) | undefined;
  onclose: (() => void) | undefined;
  onmessage: ((msg: JSONRPCMessage) => void) | undefined;
  setProtocolVersion: ((v: string) => void) | undefined;
  start(): Promise<void>;
  close(): Promise<void>;
  send(msg: JSONRPCMessage): Promise<void>;
}

function makeFakeTransport(
  overrides: {
    send?: (msg: JSONRPCMessage) => Promise<void>;
    start?: () => Promise<void>;
    close?: () => Promise<void>;
  } = {},
): FakeTransport {
  return {
    onerror: undefined,
    onclose: undefined,
    onmessage: undefined,
    setProtocolVersion: undefined,
    async start() {
      await overrides.start?.();
    },
    async close() {
      await overrides.close?.();
    },
    async send(msg: JSONRPCMessage) {
      await overrides.send?.(msg);
    },
  };
}

function makeStderr(): { write: (s: string) => void; output: () => string } {
  const parts: string[] = [];
  return {
    write: (s: string) => {
      parts.push(s);
    },
    output: () => parts.join(''),
  };
}

describe('bridgeStdioToHttpMcp error paths', () => {
  test('notification-forward failure logs to stderr and leaves bridge alive', async () => {
    const stderr = makeStderr();
    let httpSendCalled = false;

    const fakeHttp = makeFakeTransport({
      send: async () => {
        httpSendCalled = true;
        throw new Error('connection refused');
      },
    });
    const fakeStdio = makeFakeTransport({
      send: async () => {
        throw new Error('send should not be called for a notification');
      },
    });

    const bridge = await bridgeStdioToHttpMcp('http://localhost:9999/mcp', {
      stderr: stderr as unknown as NodeJS.WritableStream,
      createStdioTransport: () => fakeStdio,
      createHttpTransport: () => fakeHttp,
    });

    fakeStdio.onmessage?.({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    } as JSONRPCMessage);

    await vi.waitFor(
      () => {
        expect(httpSendCalled).toBe(true);
        expect(stderr.output()).toContain('failed to forward stdio notification');
        expect(stderr.output()).toContain('connection refused');
      },
      { timeout: 5_000, interval: 5 },
    );

    await bridge.close();
  });

  test('double-fault: http.send throws and stdio error-response send also throws — logs both', async () => {
    const stderr = makeStderr();

    const fakeHttp = makeFakeTransport({
      send: async () => {
        throw new Error('http send failed');
      },
    });
    const fakeStdio = makeFakeTransport({
      send: async () => {
        throw new Error('stdio send failed');
      },
    });

    const bridge = await bridgeStdioToHttpMcp('http://localhost:9999/mcp', {
      stderr: stderr as unknown as NodeJS.WritableStream,
      createStdioTransport: () => fakeStdio,
      createHttpTransport: () => fakeHttp,
    });

    fakeStdio.onmessage?.({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/list',
      params: {},
    } as JSONRPCMessage);

    await vi.waitFor(
      () => {
        const out = stderr.output();
        expect(out).toContain('failed to write stdio error response');
        expect(out).toContain('stdio send failed');
      },
      { timeout: 5_000, interval: 5 },
    );

    await bridge.close();
  });
});

describe('bridgeStdioToHttpMcp oversize stdin messages', () => {
  function sized(prefix: string, suffix: string, totalBytes: number): Buffer {
    return Buffer.from(prefix + 'x'.repeat(totalBytes - prefix.length - suffix.length) + suffix);
  }

  function oversizeToolCall(id: number, totalBytes: number): Buffer {
    return sized(
      '{"method":"tools/call","params":{"name":"write","arguments":{"pad":"',
      `"}},"jsonrpc":"2.0","id":${id}}\n`,
      totalBytes,
    );
  }

  async function startBridge() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdoutLines: string[] = [];
    let stdoutRest = '';
    stdout.on('data', (chunk: Buffer) => {
      const parts = (stdoutRest + chunk.toString('utf8')).split('\n');
      stdoutRest = parts.pop() ?? '';
      stdoutLines.push(...parts);
    });
    const forwarded: JSONRPCMessage[] = [];
    const state = { closed: false };
    const fakeHttp = makeFakeTransport({
      send: async (msg) => {
        forwarded.push(msg);
      },
    });
    const bridge = await bridgeStdioToHttpMcp('http://localhost:9999/mcp', {
      stderr: makeStderr() as unknown as NodeJS.WritableStream,
      stdin,
      stdout,
      onclose: () => {
        state.closed = true;
      },
      createHttpTransport: () => fakeHttp,
    });
    onTestFinished(() => bridge.close());
    const writeInChunks = (bytes: Buffer): void => {
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        stdin.write(bytes.subarray(offset, offset + 1024 * 1024));
      }
    };
    const writeFollowUp = (): void => {
      stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} })}\n`,
      );
    };
    return { bridge, stdin, stdoutLines, forwarded, state, writeInChunks, writeFollowUp };
  }

  test('closing the bridge stops reading stdin and leaves it no listeners', async () => {
    const { bridge, stdin } = await startBridge();

    await bridge.close();

    expect(stdin.readableFlowing).toBe(false);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.listenerCount('error')).toBe(0);
  });

  test.each([
    ['just over the shared MCP request limit', MAX_MCP_REQUEST_BYTES + 2],
    ['over the SDK stdio read buffer', 11 * 1024 * 1024],
  ])(
    'a stdin message %s gets a JSON-RPC error and the session keeps forwarding',
    async (_label, size) => {
      const { stdoutLines, forwarded, state, writeInChunks, writeFollowUp } = await startBridge();

      writeInChunks(oversizeToolCall(5, size));
      writeFollowUp();

      await vi.waitFor(() => {
        expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([6]);
        expect(stdoutLines).toHaveLength(1);
      });
      expect(JSON.parse(stdoutLines[0] ?? '')).toMatchObject({
        id: 5,
        error: {
          message: expect.stringContaining('request-too-large'),
          data: { code: 'request-too-large', appliedNothing: true },
        },
      });
      expect(state.closed).toBe(false);
    },
  );

  const justOver = MAX_MCP_REQUEST_BYTES + 64;
  const newlineInALaterChunk = MAX_MCP_REQUEST_BYTES + 1024 * 1024 + 64;

  test.each([
    [
      'as the first key',
      '{"id":7,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      7,
      justOver,
    ],
    [
      'as the first key, with its newline in a later chunk',
      '{"id":7,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      7,
      newlineInALaterChunk,
    ],
    [
      'between other members',
      '{"jsonrpc":"2.0","method":"tools/call","id":9,"params":{"pad":"',
      '"}}\n',
      9,
      justOver,
    ],
    [
      'first, ahead of a nested "id"',
      '{"id":10,"jsonrpc":"2.0","method":"tools/call","params":{"name":"write","arguments":{"path":"a","id":"doc-1","pad":"',
      '"}}}\n',
      10,
      justOver,
    ],
    [
      'as a leading fraction',
      '{"id":1.5,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'as a leading number with a leading zero',
      '{"id":01,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'after "jsonrpc"',
      '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"pad":"',
      '"}}\n',
      8,
      justOver,
    ],
    [
      'as a trailing string',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":"req-9"}\n',
      'req-9',
      justOver,
    ],
    [
      'nowhere',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'as a malformed number',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":01}\n',
      undefined,
      justOver,
    ],
    [
      'as a malformed string',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":"\\q"}\n',
      undefined,
      justOver,
    ],
  ])('the refusal carries the request id written %s', async (_label, prefix, suffix, id, size) => {
    const { stdoutLines, forwarded, writeInChunks, writeFollowUp } = await startBridge();

    writeInChunks(sized(prefix, suffix, size));
    writeFollowUp();

    await vi.waitFor(() => {
      expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([6]);
      expect(stdoutLines).toHaveLength(1);
    });
    const refusal = JSON.parse(stdoutLines[0] ?? '') as {
      id?: unknown;
      error?: { message?: string };
    };
    expect(refusal.error?.message).toContain('request-too-large');
    if (id === undefined) expect(refusal).not.toHaveProperty('id');
    else expect(refusal.id).toBe(id);
  });

  test('a message at the request limit split across chunks is forwarded intact', async () => {
    const { stdoutLines, forwarded, writeInChunks, writeFollowUp } = await startBridge();
    const line = sized(
      '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"write","arguments":{"pad":"',
      '"}}}\n',
      MAX_MCP_REQUEST_BYTES + 1,
    );

    writeInChunks(line);
    writeFollowUp();

    await vi.waitFor(() => {
      expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([5, 6]);
    });
    expect(`${JSON.stringify(forwarded[0])}\n`).toBe(line.toString('utf8'));
    expect(stdoutLines).toEqual([]);
  });
});

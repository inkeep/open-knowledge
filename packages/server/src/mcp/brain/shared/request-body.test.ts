import { expect, test } from 'vitest';
import { MAX_MCP_REQUEST_BYTES, readCappedMcpBody } from './request-body.ts';

function streamed(chunks: Uint8Array[]) {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  });
}

function post(body: ReadableStream<Uint8Array> | null, headers: Record<string, string> = {}) {
  return new Request('http://127.0.0.1/mcp', {
    method: 'POST',
    headers,
    body,
    ...(body ? { duplex: 'half' } : {}),
  } as RequestInit);
}

test('a declared length over the cap is refused before any byte is read', async () => {
  const request = post(streamed([new Uint8Array([1])]), {
    'content-length': String(MAX_MCP_REQUEST_BYTES + 1),
  });
  expect(await readCappedMcpBody(request)).toBeNull();
  expect(request.bodyUsed).toBe(false);
});

test('a streamed body is counted even when its declared length is under the cap', async () => {
  const chunk = new Uint8Array(1024 * 1024);
  const chunks = Array.from({ length: MAX_MCP_REQUEST_BYTES / chunk.byteLength + 1 }, () => chunk);
  expect(await readCappedMcpBody(post(streamed(chunks), { 'content-length': '2' }))).toBeNull();
});

test('a body under the cap or without one is read whole', async () => {
  const bytes = new TextEncoder().encode('{"a":1}');
  expect(await readCappedMcpBody(post(streamed([bytes.slice(0, 3), bytes.slice(3)])))).toEqual(
    bytes,
  );
  expect(await readCappedMcpBody(post(null))).toEqual(new Uint8Array(0));
});

test('a body of exactly the cap is accepted and one byte more is refused, declared or streamed', async () => {
  const half = MAX_MCP_REQUEST_BYTES / 2;
  const atCap = () => [new Uint8Array(half).fill(1), new Uint8Array(half).fill(2)];
  const length = (bytes: number) => ({ 'content-length': String(bytes) });
  const read = await readCappedMcpBody(post(streamed(atCap()), length(MAX_MCP_REQUEST_BYTES)));
  expect(read?.byteLength).toBe(MAX_MCP_REQUEST_BYTES);
  expect(read?.[half - 1]).toBe(1);
  expect(read?.[half]).toBe(2);
  expect((await readCappedMcpBody(post(streamed(atCap()))))?.byteLength).toBe(
    MAX_MCP_REQUEST_BYTES,
  );
  expect(
    await readCappedMcpBody(post(streamed(atCap()), length(MAX_MCP_REQUEST_BYTES + 1))),
  ).toBeNull();
  expect(await readCappedMcpBody(post(streamed([...atCap(), new Uint8Array(1)])))).toBeNull();
});

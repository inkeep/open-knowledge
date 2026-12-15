export const MAX_MCP_REQUEST_BYTES = 8 * 1024 * 1024;

export const MAX_MCP_TOOL_INPUT_ELEMENTS = 10_000;

export function parseMcpJson(bytes: ArrayBuffer | Uint8Array): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export function isToolCall(body: unknown): body is { readonly method: 'tools/call' } {
  return (
    typeof body === 'object' && body !== null && 'method' in body && body.method === 'tools/call'
  );
}

export function calledToolName(body: unknown): string | undefined {
  if (!isToolCall(body)) return undefined;
  const params = 'params' in body ? body.params : undefined;
  return params && typeof params === 'object' && 'name' in params && typeof params.name === 'string'
    ? params.name
    : undefined;
}

export async function readCappedMcpBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number.parseInt(request.headers.get('content-length') ?? '', 10) > MAX_MCP_REQUEST_BYTES)
    return null;
  if (request.body === null) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > MAX_MCP_REQUEST_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(read.value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

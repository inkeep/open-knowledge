import {
  type ForwardedToolCall,
  serializeToolCall,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { MAX_MCP_REQUEST_BYTES } from '@inkeep/openknowledge-server/brain-mcp-request-body';
import { UsageError } from './schema.ts';

export function assertRequestSize(call: ForwardedToolCall): void {
  if (Buffer.byteLength(serializeToolCall(call), 'utf8') > MAX_MCP_REQUEST_BYTES)
    throw new UsageError(
      'request-too-large: The complete request exceeds 8 MiB. Split the input into smaller requests. Nothing was sent.',
    );
}

export async function readTextStdin(source: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const parts: string[] = [];
  let bytes = 0;
  const decode = (chunk?: Uint8Array) => {
    let text: string;
    try {
      text = decoder.decode(chunk, { stream: chunk !== undefined });
    } catch {
      throw new UsageError(
        'invalid-stdin: Standard input must be valid UTF-8 text. Nothing was sent.',
      );
    }
    if (text.includes('\0'))
      throw new UsageError('invalid-stdin: Standard input cannot contain NUL. Nothing was sent.');
    parts.push(text);
  };
  for await (const chunk of source) {
    bytes += chunk.byteLength;
    if (bytes > MAX_MCP_REQUEST_BYTES)
      throw new UsageError(
        'request-too-large: Standard input exceeds the 8 MiB request limit. Split the input. Nothing was sent.',
      );
    decode(chunk);
  }
  decode();
  return parts.join('');
}

export async function prepareExecStdin(
  call: ForwardedToolCall,
  requested: boolean,
  source: AsyncIterable<Uint8Array>,
): Promise<ForwardedToolCall> {
  if (call.tool !== 'exec' || !requested) return call;
  return { ...call, arguments: { ...call.arguments, stdin: await readTextStdin(source) } };
}

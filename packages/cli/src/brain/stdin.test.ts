import { serializeToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { MAX_MCP_REQUEST_BYTES } from '@inkeep/openknowledge-server/brain-mcp-request-body';
import { expect, test, vi } from 'vitest';
import { assertRequestSize, prepareExecStdin, readTextStdin } from './stdin.ts';

async function* chunks(values: readonly Uint8Array[]) {
  yield* values;
}
const call = (stdin?: string) => ({
  tool: 'exec',
  arguments: { command: 'wc -c', ...(stdin === undefined ? {} : { stdin }) },
  client: { name: 'cli', version: '1' },
  signal: new AbortController().signal,
});

test('strict streaming decode preserves BOM, CRLF and Unicode split across every byte', async () => {
  const text = '\uFEFFfirst\r\né🧭\r\n';
  const bytes = Buffer.from(text);
  expect(await readTextStdin(chunks([...bytes].map((byte) => Uint8Array.of(byte))))).toBe(text);
  expect(await readTextStdin(chunks([]))).toBe('');
});

for (const bytes of [
  [0xc3, 0x28],
  [0xf0, 0x9f],
  [0xed, 0xa0, 0x80],
  [0x61, 0, 0x62],
]) {
  test(`rejects invalid byte sequence ${bytes.join(',')} without reflecting input`, async () => {
    const sentinel = Buffer.from('SECRET_STDIN_SENTINEL');
    const failed = readTextStdin(chunks([sentinel, ...bytes.map((byte) => Uint8Array.of(byte))]));
    await expect(failed).rejects.toThrow('invalid-stdin:');
    await expect(failed).rejects.not.toThrow('SECRET_STDIN_SENTINEL');
  });
}

test('oversized input stops consuming before later chunks', async () => {
  let consumed = 0;
  async function* input() {
    for (let chunk = 0; chunk < 20; chunk++) {
      consumed++;
      yield Buffer.alloc(1024 * 1024, 'a');
    }
  }
  await expect(readTextStdin(input())).rejects.toThrow('request-too-large:');
  expect(consumed).toBe(9);
});

test('unrequested input is left unread, with no iteration or consuming listeners', async () => {
  const iterate = vi.fn(() => chunks([Buffer.from('DO_NOT_READ')]));
  const source = { [Symbol.asyncIterator]: iterate, on: vi.fn() };
  const original = call();
  expect(await prepareExecStdin(original, false, source)).toBe(original);
  expect(original.arguments).not.toHaveProperty('stdin');
  expect(iterate).not.toHaveBeenCalled();
  expect(source.on).not.toHaveBeenCalled();
});

test('explicit empty input is present and remains distinct from omission', async () => {
  expect((await prepareExecStdin(call(), true, chunks([]))).arguments).toHaveProperty('stdin', '');
});

test('size limit measures the exact canonical envelope including escapes and metadata', () => {
  const base = call('');
  const budget = MAX_MCP_REQUEST_BYTES - Buffer.byteLength(serializeToolCall(base));
  expect(() => assertRequestSize(call('a'.repeat(budget)))).not.toThrow();
  expect(() => assertRequestSize(call('a'.repeat(budget + 1)))).toThrow('request-too-large:');
  expect(() => assertRequestSize(call('\n'.repeat(5 * 1024 * 1024)))).toThrow('request-too-large:');
  expect(() => assertRequestSize(call('a'.repeat(7 * 1024 * 1024)))).not.toThrow();
  const boundary = call('a'.repeat(budget));
  expect(() => assertRequestSize({ ...boundary, client: { name: 'longer-client-name' } })).toThrow(
    'request-too-large:',
  );
  expect(() =>
    assertRequestSize({ ...boundary, identity: { agentName: 'a'.repeat(100) } }),
  ).not.toThrow();
});

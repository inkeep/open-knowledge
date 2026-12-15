import { Buffer } from 'node:buffer';
import { normalizeMcpClientName } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  handshakeClientOf,
  LEGACY_SESSION_HEADER,
  withHandshakeSession,
} from './handshake-session.ts';

function issuedFor(clientInfo: unknown): string | null {
  return withHandshakeSession(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo } },
    new Response('{}', { status: 200 }),
  ).headers.get(LEGACY_SESSION_HEADER);
}

function forged(payload: unknown): string {
  return `okc1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.nonce`;
}

describe('a legacy handshake session ID', () => {
  test('carries the client name it was issued for', () => {
    expect(handshakeClientOf(issuedFor({ name: 'codex', version: '1.2.0' }))).toEqual({
      name: 'codex',
      version: '1.2.0',
    });
  });

  test.each([
    ['<Claude  Code>', 'Claude Code'],
    ['Tool\nName', 'Tool Name'],
    [`Codex ${'x'.repeat(300)}`, `Codex ${'x'.repeat(122)}`],
  ])('cleans a name %j to %j, as a session name header is cleaned', (sent, read) => {
    expect(handshakeClientOf(forged({ name: sent }))?.name).toBe(read);
  });

  test.each([
    ['absent', null],
    ['not one this server issues', 'someone-elses-session'],
    ['undecodable', 'okc1.%%%.nonce'],
    ['carrying no name', forged({ version: '1.0.0' })],
    ['carrying a blank name', forged({ name: '   ' })],
  ])('names no client when it is %s', (_case, sessionId) => {
    expect(handshakeClientOf(sessionId)).toBeUndefined();
  });

  test('a long non-ASCII name and version still give an ID that reads back the name', () => {
    const name = '名'.repeat(200);
    const read = handshakeClientOf(issuedFor({ name, version: '版'.repeat(200) }));
    expect(read?.name).toBe(normalizeMcpClientName(name));
  });

  test('is issued only for a successful initialize that names its client', () => {
    expect(issuedFor({ version: '1.0.0' })).toBeNull();
    expect(
      withHandshakeSession(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} },
        new Response('{}', { status: 200 }),
      ).headers.get(LEGACY_SESSION_HEADER),
    ).toBeNull();
    expect(
      withHandshakeSession(
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } },
        new Response('{}', { status: 400 }),
      ).headers.get(LEGACY_SESSION_HEADER),
    ).toBeNull();
  });
});

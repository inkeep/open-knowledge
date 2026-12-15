import { describe, expect, test } from 'vitest';
import { parseKeepaliveIdentity } from './collaboration-host.ts';

describe('parseKeepaliveIdentity', () => {
  test('returns null when url is undefined', () => {
    expect(parseKeepaliveIdentity(undefined)).toBeNull();
  });

  test('returns null when url is empty string', () => {
    expect(parseKeepaliveIdentity('')).toBeNull();
  });

  test('returns null when no identity params present', () => {
    expect(parseKeepaliveIdentity('/collab/keepalive?connectionId=abc')).toBeNull();
  });

  test('returns null when displayName missing', () => {
    expect(
      parseKeepaliveIdentity('/collab/keepalive?connectionId=abc&clientName=claude&colorSeed=seed'),
    ).toBeNull();
  });

  test('returns null when clientName missing', () => {
    expect(
      parseKeepaliveIdentity(
        '/collab/keepalive?connectionId=abc&displayName=Claude&colorSeed=seed',
      ),
    ).toBeNull();
  });

  test('returns null when colorSeed missing', () => {
    expect(
      parseKeepaliveIdentity(
        '/collab/keepalive?connectionId=abc&displayName=Claude&clientName=claude',
      ),
    ).toBeNull();
  });

  test('returns identity bundle when all three params present', () => {
    expect(
      parseKeepaliveIdentity(
        '/collab/keepalive?connectionId=abc&displayName=Claude&clientName=claude&colorSeed=Claude',
      ),
    ).toEqual({ displayName: 'Claude', clientName: 'claude', colorSeed: 'Claude' });
  });

  test('decodes URL-encoded values (spaces, special chars)', () => {
    expect(
      parseKeepaliveIdentity(
        '/collab/keepalive?connectionId=abc&displayName=Claude%20Code&clientName=claude-code&colorSeed=Claude%20Code',
      ),
    ).toEqual({
      displayName: 'Claude Code',
      clientName: 'claude-code',
      colorSeed: 'Claude Code',
    });
  });

  test('rejects empty string in any field (defense-in-depth)', () => {
    expect(
      parseKeepaliveIdentity(
        '/collab/keepalive?connectionId=abc&displayName=&clientName=claude&colorSeed=Claude',
      ),
    ).toBeNull();
  });

  test('rejects control chars (log-injection / awareness-pollution defense)', () => {
    const dirty =
      '/collab/keepalive?connectionId=abc&displayName=Claude%0D%0Aadmin&clientName=claude&colorSeed=Claude';
    expect(parseKeepaliveIdentity(dirty)).toBeNull();
  });

  test('rejects DEL (0x7f)', () => {
    const dirty =
      '/collab/keepalive?connectionId=abc&displayName=Claude%7F&clientName=claude&colorSeed=Claude';
    expect(parseKeepaliveIdentity(dirty)).toBeNull();
  });

  test('rejects values longer than 256 chars (bounded-cardinality defense)', () => {
    const long = 'a'.repeat(257);
    const dirty = `/collab/keepalive?connectionId=abc&displayName=${long}&clientName=claude&colorSeed=Claude`;
    expect(parseKeepaliveIdentity(dirty)).toBeNull();
  });

  test('accepts values up to 256 chars exactly', () => {
    const just256 = 'a'.repeat(256);
    const url = `/collab/keepalive?connectionId=abc&displayName=${just256}&clientName=claude&colorSeed=Claude`;
    expect(parseKeepaliveIdentity(url)?.displayName).toBe(just256);
  });
});

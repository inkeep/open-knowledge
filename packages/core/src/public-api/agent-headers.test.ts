import { describe, expect, test } from 'vitest';
import {
  AGENT_CONNECTION_ID_MAX_LENGTH,
  AGENT_CONNECTION_ID_PATTERN,
  AGENT_EDIT_IDENTITY_HEADERS,
  normalizeMcpClientName,
  parseAgentIdentityHeaderValues,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from './agent-headers.ts';

describe('parseAgentIdentityHeaderValues', () => {
  test('publishes the connection ID runtime limits on every declared agent header pair', () => {
    const connection = AGENT_EDIT_IDENTITY_HEADERS.find(
      (header) => header.name === SESSION_ID_HEADER,
    ) as { readonly schema?: Record<string, unknown> } | undefined;
    expect(connection?.schema).toEqual({
      minLength: 1,
      maxLength: AGENT_CONNECTION_ID_MAX_LENGTH,
      pattern: AGENT_CONNECTION_ID_PATTERN.source,
    });
  });

  test('accepts a connection ID with a human-readable display name', () => {
    expect(parseAgentIdentityHeaderValues('writer-7', 'Claude T1')).toEqual({
      kind: 'identified',
      connectionId: 'writer-7',
      agentName: 'Claude T1',
    });
  });

  test('accepts a connection ID without a display name', () => {
    expect(parseAgentIdentityHeaderValues('writer-7', undefined)).toEqual({
      kind: 'identified',
      connectionId: 'writer-7',
    });
  });

  test('accepts a display name without a connection ID, normalized the same way', () => {
    expect(parseAgentIdentityHeaderValues(undefined, '  <Claude Code>  ')).toEqual({
      kind: 'named',
      agentName: 'Claude Code',
    });
  });

  test.each(['', '   ', 'line\nname'])(
    'refuses an invalid display name sent without a connection ID: %j',
    (agentName) => {
      expect(parseAgentIdentityHeaderValues(undefined, agentName)).toEqual({
        kind: 'invalid',
        field: SESSION_NAME_HEADER,
      });
    },
  );

  test('refuses an invalid connection ID even beside a valid display name', () => {
    expect(parseAgentIdentityHeaderValues('bad connection', 'Claude Code')).toEqual({
      kind: 'invalid',
      field: SESSION_ID_HEADER,
    });
  });

  test.each([
    ['', SESSION_ID_HEADER],
    ['bad connection', SESSION_ID_HEADER],
    ['a'.repeat(65), SESSION_ID_HEADER],
  ])('refuses invalid connection ID %j', (connectionId, field) => {
    expect(parseAgentIdentityHeaderValues(connectionId, undefined)).toEqual({
      kind: 'invalid',
      field,
    });
  });

  test.each(['', '   '])('refuses invalid display name %j', (agentName) => {
    expect(parseAgentIdentityHeaderValues('writer-7', agentName)).toEqual({
      kind: 'invalid',
      field: SESSION_NAME_HEADER,
    });
  });

  test.each([
    'R\u00e9lease',
    'R\ufffdlease',
    'Claude \u{1F600}',
    '\u6a5f\u68b0',
    '\u00e6\u00a9\u009f\u00e6\u00a2\u00b0',
    'next-line\u0085name',
  ])('a display name the runtime decoded beyond ASCII is identified: %j', (agentName) => {
    expect(parseAgentIdentityHeaderValues('writer-7', agentName)).toEqual({
      kind: 'identified',
      connectionId: 'writer-7',
      agentName,
    });
  });

  test('normalizing an overlong display name never cuts a character or emoji sequence apart', () => {
    expect(parseAgentIdentityHeaderValues('writer-7', `${'a'.repeat(127)}\u{1F600}`)).toEqual({
      kind: 'identified',
      connectionId: 'writer-7',
      agentName: 'a'.repeat(127),
    });
    expect(
      parseAgentIdentityHeaderValues(
        'writer-7',
        `${'a'.repeat(124)}\u{1F468}\u200d\u{1F469}\u200d\u{1F467}`,
      ),
    ).toEqual({ kind: 'identified', connectionId: 'writer-7', agentName: 'a'.repeat(124) });
  });

  test.each(['nul\u0000name', 'bell\u0007name', 'line\nname', 'del\u007fname'])(
    'a display name with an ASCII control character other than tab is invalid: %j',
    (agentName) => {
      expect(parseAgentIdentityHeaderValues('writer-7', agentName)).toEqual({
        kind: 'invalid',
        field: SESSION_NAME_HEADER,
      });
    },
  );

  test('a display name with a tab is identified', () => {
    expect(parseAgentIdentityHeaderValues('writer-7', 'Release\tbot')).toMatchObject({
      kind: 'identified',
      agentName: 'Release\tbot',
    });
  });

  test('normalizes an overlong display name to the contract limit', () => {
    expect(parseAgentIdentityHeaderValues('writer-7', `  ${'a'.repeat(129)}  `)).toEqual({
      kind: 'identified',
      connectionId: 'writer-7',
      agentName: 'a'.repeat(128),
    });
  });
});

describe('normalizeMcpClientName', () => {
  test.each([
    ['codex', 'codex'],
    ['<Claude  Code>', 'Claude Code'],
    ['Tool\nName', 'Tool Name'],
    ['Tool < > Name', 'Tool Name'],
    [`${'x'.repeat(127)}😀`, 'x'.repeat(127)],
    ['Esc\u001bNul\u0000Bell\u0007', 'Esc Nul Bell'],
    [`Codex ${'x'.repeat(300)}`, `Codex ${'x'.repeat(122)}`],
  ])('cleans %j to %j', (sent, stored) => {
    expect(normalizeMcpClientName(sent)).toBe(stored);
  });

  test.each([[undefined], [''], ['   '], ['\u0000\u0007']])('names nothing for %j', (sent) => {
    expect(normalizeMcpClientName(sent)).toBeNull();
  });

  test.each([
    [` Tool \t\u0007 Name ${'y'.repeat(200)}`],
    ['Tool < > Name'],
    ['<a> <b>  <c>'],
    [`${'x'.repeat(126)} <😀>`],
  ])('gives the same name for %j whether it is cleaned once or twice', (sent) => {
    const once = normalizeMcpClientName(sent);
    expect(normalizeMcpClientName(once)).toBe(once);
  });
});

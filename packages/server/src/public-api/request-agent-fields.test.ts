import { CLIENT_CONNECTION_TYPES } from '@inkeep/openknowledge-core/client-version';
import { describe, expect, test } from 'vitest';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import { withRequestAgent } from './request-agent-fields.ts';

function requestWith(headers: Record<string, string>): Request {
  return new Request('http://127.0.0.1/v1/brains/local/documents/notes', {
    method: 'POST',
    headers,
  });
}

describe('withRequestAgent', () => {
  test('adds the connection ID and agent name headers to the operation input', () => {
    const input = { documentPath: 'notes', summary: 'Fix headings' };
    const merged = withRequestAgent({
      input,
      context: {
        request: requestWith({
          'openknowledge-session-id': 'conn-1',
          'openknowledge-session-name': 'Codex',
        }),
      },
    });
    expect(merged).toEqual({
      documentPath: 'notes',
      summary: 'Fix headings',
      agentId: 'conn-1',
      agentName: 'Codex',
    });
  });

  test('leaves the input without agent fields when neither header is sent', () => {
    const merged = withRequestAgent({
      input: { documentPath: 'notes' },
      context: { request: requestWith({}) },
    });
    expect(merged).toEqual({ documentPath: 'notes' });
  });

  test('a connection ID alone is enough to credit the agent', () => {
    const merged = withRequestAgent({
      input: { documentPath: 'notes' },
      context: { request: requestWith({ 'openknowledge-session-id': 'conn-1' }) },
    });
    expect(merged).toEqual({ documentPath: 'notes', agentId: 'conn-1' });
  });

  test('normalizes a human display name before it reaches a write operation', () => {
    const merged = withRequestAgent({
      input: { documentPath: 'notes' },
      context: {
        request: requestWith({
          'openknowledge-session-id': 'conn-1',
          'openknowledge-session-name': '  Rélease <bot>  ',
        }),
      },
    });
    expect(merged).toEqual({
      documentPath: 'notes',
      agentId: 'conn-1',
      agentName: 'Rélease bot',
    });
  });

  test.each([
    { 'openknowledge-session-id': 'bad connection', 'openknowledge-session-name': 'Codex' },
    { 'openknowledge-session-id': 'conn-1', 'openknowledge-session-name': '   ' },
  ])('refuses malformed identity headers before producing operation input', (headers) => {
    expect(() =>
      withRequestAgent({
        input: { documentPath: 'notes' },
        context: { request: requestWith(headers) },
      }),
    ).toThrow(BrainOperationRefusal);
  });

  test('accepts a name sent without a connection ID and adds no agent run fields', () => {
    expect(
      withRequestAgent({
        input: { documentPath: 'notes' },
        context: { request: requestWith({ 'openknowledge-session-name': 'Codex' }) },
      }),
    ).toEqual({ documentPath: 'notes' });
  });

  test('refuses a blank name sent without a connection ID', () => {
    let thrown: unknown;
    try {
      withRequestAgent({
        input: { documentPath: 'notes' },
        context: { request: requestWith({ 'openknowledge-session-name': '   ' }) },
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(BrainOperationRefusal);
    expect(thrown).toMatchObject({
      code: 'BAD_REQUEST',
      data: {
        reason: 'invalid_request',
        detail: expect.stringContaining('openknowledge-session-name'),
      },
    });
  });
});

test('an unknown connection type is refused with advice to send a known one, not to drop the header', () => {
  expect(() =>
    withRequestAgent({
      input: {},
      context: { request: requestWith({ 'openknowledge-connection-type': 'made-up' }) },
    }),
  ).toThrow(
    expect.objectContaining({
      message: 'Unknown openknowledge-connection-type value.',
      data: expect.objectContaining({
        detail: `Send one of ${CLIENT_CONNECTION_TYPES.join(', ')} in openknowledge-connection-type.`,
      }),
    }),
  );
});

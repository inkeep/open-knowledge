import { describe, expect, test } from 'vitest';
import { fillRelayedBrainAnswer } from './answers.ts';

const relayed = (structuredContent: Record<string, unknown>) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
  structuredContent,
});

describe('a tool result relayed from an earlier local server', () => {
  test('search results get a null snippet where that server left it out', () => {
    const result = fillRelayedBrainAnswer(
      'search',
      relayed({ items: [{ id: 'doc_1', kind: 'document', path: 'a.md', title: 'A' }] }),
      { query: 'a' },
    );
    expect(result.structuredContent).toEqual({
      items: [{ id: 'doc_1', kind: 'document', path: 'a.md', title: 'A', snippet: null }],
    });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(
      result.structuredContent,
    );
  });

  test('settings entries get a null changeBlocked', () => {
    const result = fillRelayedBrainAnswer(
      'settings',
      relayed({
        settings: { 'validation.links': { value: 'warn', source: 'default', canChange: true } },
      }),
      { op: { kind: 'get' } },
    );
    expect(result.structuredContent).toMatchObject({
      settings: { 'validation.links': { changeBlocked: null } },
    });
  });

  test('device settings relayed while the bundled tool list is advertised get a null changeBlocked', () => {
    const result = fillRelayedBrainAnswer(
      'settings',
      relayed({
        settings: { 'appearance.theme': { value: 'system', source: 'default', canChange: true } },
      }),
      { op: { kind: 'get_device' } },
      { call: async () => undefined, listTools: async () => undefined },
    );
    expect(result.structuredContent).toMatchObject({
      settings: { 'appearance.theme': { changeBlocked: null } },
    });
  });

  test('a refused call is passed through unchanged', () => {
    const refused = { ...relayed({ code: 'NOT_FOUND' }), isError: true };
    expect(fillRelayedBrainAnswer('search', refused, { query: 'a' })).toBe(refused);
  });
});

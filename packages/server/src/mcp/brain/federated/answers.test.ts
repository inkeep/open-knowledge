import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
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

  test('a brain with an unreadable file keeps the same settings in both relay channels', async () => {
    const answer = {
      settings: {
        'validation.links': {
          value: 'on',
          source: 'unreadable',
          capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        },
      },
      unreadable: { file: 'config.yml', line: 2, column: 1, message: 'Invalid YAML' },
    };
    const result = fillRelayedBrainAnswer('settings', relayed(answer), { op: { kind: 'get' } });
    const schema = publicApiContract.brains.settings.get['~orpc'].outputSchemas?.[0];
    expect(await schema?.['~standard'].validate(result.structuredContent)).toEqual({
      value: answer,
    });
    expect(result.structuredContent).toEqual(answer);
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
  });

  test.each(['get_device', 'update_device'])(
    'keeps the %s answer intact in both relay channels',
    (kind) => {
      const answer = {
        settings: {
          'diagnostics.record': {
            value: true,
            source: 'default',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      };
      const result = fillRelayedBrainAnswer(
        'settings',
        relayed(answer),
        { op: { kind } },
        { call: async () => undefined, listTools: async () => undefined },
      );
      expect(result.structuredContent).toEqual(answer);
      expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(answer) }]);
    },
  );

  test('a refused call is passed through unchanged', () => {
    const refused = { ...relayed({ code: 'NOT_FOUND' }), isError: true };
    expect(fillRelayedBrainAnswer('search', refused, { query: 'a' })).toBe(refused);
  });
});

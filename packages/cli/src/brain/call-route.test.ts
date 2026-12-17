import type { CallToolResult } from '@inkeep/openknowledge-server/brain-forwarding';
import { expect, test } from 'vitest';
import { olderProcessAnswer } from './call-route.ts';

const refused: CallToolResult = {
  isError: true,
  content: [
    {
      type: 'text',
      text: "Input validation error: Invalid arguments for tool brains: op.kind: Invalid discriminator value. Expected 'list' | 'get' | 'update'",
    },
  ],
};

test('a text-only rejection of a valid brain usage call advises restarting the older host', () => {
  const call = { tool: 'brains', arguments: { op: { kind: 'get_usage', includeBreakdown: true } } };
  expect(olderProcessAnswer(call, refused).structuredContent).toMatchObject({
    error: { code: 'server-outdated', retryable: false },
  });
});

test('a malformed usage call keeps the input error even when the host rejects the op kind', () => {
  const call = {
    tool: 'brains',
    arguments: { op: { kind: 'get_usage', includeBreakdown: 'wrong' } },
  };
  expect(olderProcessAnswer(call, refused)).toBe(refused);
});

test('a legacy argument refusal is not a reason to restart the background host', () => {
  const call = { tool: 'brains', arguments: { op: { kind: 'get_usage' } } };
  const legacy: CallToolResult = {
    isError: true,
    content: [{ type: 'text', text: 'Input validation error: legacy-arguments: unexpected key' }],
  };
  expect(olderProcessAnswer(call, legacy)).toBe(legacy);
});

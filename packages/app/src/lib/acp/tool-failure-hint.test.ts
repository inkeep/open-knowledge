import { expect, test } from 'vitest';
import type { RenderedPermission } from './thread-event-model';
import { classifyToolFailure } from './tool-failure-hint';

test('does not put a denial on you for a prompt that was approved for you', () => {
  const permission: RenderedPermission = {
    kind: 'permission',
    requestId: 'r1',
    title: 'Run npm test?',
    toolKind: 'execute',
    options: [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    ],
    resolved: { optionId: 'yes', auto: true },
    toolCallId: 'c1',
    mergedIntoToolCall: true,
  };
  const failed = {
    status: 'failed' as const,
    identity: null,
    content: ['Error: exit code 1'],
  };
  expect(classifyToolFailure(failed, permission)).toBe(null);
});

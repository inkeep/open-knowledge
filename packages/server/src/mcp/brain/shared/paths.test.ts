import { describe, expect, test } from 'vitest';
import { runBrainCommand } from '../../../bash/brain-shell.ts';
import { memoryStore } from '../../../bash/crdt-fs.test-helper.ts';
import { heredocWrite } from './paths.ts';

describe('heredocWrite', () => {
  test.each([
    ['an empty file', '', 0],
    ['a single newline', '\n', 1],
    ['text without a trailing newline', 'no newline', 10],
    ['text with a trailing newline', 'line\n', 5],
    ['text that contains the delimiter', 'OK_WRITE\n', 9],
  ])('writes %s byte for byte', async (_name, content, bytes) => {
    const store = memoryStore({ 'target.md': 'previous\n' });
    const result = await runBrainCommand({
      store,
      command: `${heredocWrite('target.md', content)}\ncat target.md`,
    });

    expect(result.refusal).toBeUndefined();
    expect(result.stdout).toBe(content);
    expect(result.changes?.wrote).toEqual([{ path: 'target.md', op: 'update', bytes }]);
  });
});

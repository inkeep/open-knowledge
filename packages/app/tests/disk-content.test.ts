import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { diskContent } from './integration/disk-content.test-helper';

test('diskContent reads once per tick and returns the bytes that satisfied the predicate', async () => {
  const contentDir = join(tmpdir(), 'ok-first-edit-read');
  const path = join(contentDir, 'page.md');
  const missing = () => Object.assign(new Error('page file replaced'), { code: 'ENOENT' });
  const outcomes: Array<string | Error> = [missing(), 'Typed\n', missing(), 'Typed text\n'];
  const reads: string[] = [];
  expect(
    await diskContent({ contentDir }, 'page.md', ['Typed text'], (readPath) => {
      reads.push(readPath);
      const outcome = outcomes.shift();
      if (outcome === undefined) throw new Error('read past the scripted outcomes');
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }),
  ).toBe('Typed text\n');
  expect(reads).toEqual(Array(4).fill(path));
});

test('diskContent propagates a non-ENOENT read error after one read', async () => {
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  let reads = 0;
  await expect(
    diskContent({ contentDir: tmpdir() }, 'page.md', ['Typed text'], () => {
      reads += 1;
      throw denied;
    }),
  ).rejects.toBe(denied);
  expect(reads).toBe(1);
});

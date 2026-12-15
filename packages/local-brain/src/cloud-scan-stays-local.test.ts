import { expect, test } from 'vitest';
import { STAYS_LOCAL_PATH_LIMIT, staysLocalItem } from './cloud-scan.ts';

test('a stays-local case lists up to the path limit in order and counts every path by top folder', () => {
  const paths = [
    ...Array.from(
      { length: 150 },
      (_, index) => `node_modules/pkg-${String(index).padStart(3, '0')}/README.md`,
    ),
    ...Array.from(
      { length: 100 },
      (_, index) => `archive/note-${String(index).padStart(3, '0')}.md`,
    ),
    'top.md',
  ].reverse();

  const [item] = staysLocalItem('ignored-document', paths);

  expect(item?.count).toBe(251);
  expect(item?.examples).toHaveLength(STAYS_LOCAL_PATH_LIMIT);
  expect(item?.examples).toEqual([...paths].sort().slice(0, STAYS_LOCAL_PATH_LIMIT));
  expect(item?.folders).toEqual([
    { folder: 'archive', count: 100 },
    { folder: 'node_modules', count: 150 },
    { folder: '', count: 1 },
  ]);
});

test('a stays-local case with only a count lists no paths or folders, and an empty case is left out', () => {
  expect(staysLocalItem('agent-conversations', [], 4)).toEqual([
    { kind: 'agent-conversations', count: 4, examples: [], folders: [] },
  ]);
  expect(staysLocalItem('secret-file', [])).toEqual([]);
});

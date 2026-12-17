import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { RecentlyRemovedDocs, type RemovalEntry } from './recently-removed-docs.ts';

describe('RecentlyRemovedDocs — basic shape', () => {
  test('starts empty with no entries', () => {
    const cache = new RecentlyRemovedDocs(10);
    expect(cache.size).toBe(0);
    expect(cache.has(storedDocumentPath('any.md'))).toBe(false);
    expect(cache.get(storedDocumentPath('any.md'))).toBeUndefined();
  });

  test('setRenamed stores tagged renamed entry with newDocumentPath + addedAt', () => {
    let nowVal = 1_000;
    const cache = new RecentlyRemovedDocs(10, { now: () => nowVal });
    nowVal = 1_234;
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
    const entry = cache.get(storedDocumentPath('a.md'));
    expect(entry).toEqual({ kind: 'renamed', newDocumentPath: 'b.md', addedAt: 1_234 });
  });

  test('setDeleted stores tagged deleted entry with addedAt and no newDocumentPath', () => {
    let nowVal = 5_000;
    const cache = new RecentlyRemovedDocs(10, { now: () => nowVal });
    nowVal = 5_678;
    cache.setDeleted(storedDocumentPath('a.md'));
    const entry = cache.get(storedDocumentPath('a.md')) as RemovalEntry;
    expect(entry.kind).toBe('deleted');
    expect(entry.addedAt).toBe(5_678);
    expect((entry as { newDocumentPath?: string }).newDocumentPath).toBeUndefined();
  });

  test('has() returns true without promoting', () => {
    const cache = new RecentlyRemovedDocs(2);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    expect(cache.has(storedDocumentPath('a.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('b.md'))).toBe(true);
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    expect(cache.has(storedDocumentPath('a.md'))).toBe(false);
    expect(cache.has(storedDocumentPath('b.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('c.md'))).toBe(true);
  });

  test('delete() is idempotent', () => {
    const cache = new RecentlyRemovedDocs(2);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.delete(storedDocumentPath('a.md'));
    expect(cache.has(storedDocumentPath('a.md'))).toBe(false);
    expect(() => cache.delete(storedDocumentPath('a.md'))).not.toThrow();
    expect(() => cache.delete(storedDocumentPath('never-existed.md'))).not.toThrow();
    expect(cache.size).toBe(0);
  });

  test('size getter reflects current cardinality', () => {
    const cache = new RecentlyRemovedDocs(10);
    expect(cache.size).toBe(0);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    expect(cache.size).toBe(1);
    cache.setDeleted(storedDocumentPath('b.md'));
    expect(cache.size).toBe(2);
    cache.delete(storedDocumentPath('a.md'));
    expect(cache.size).toBe(1);
  });
});

describe('RecentlyRemovedDocs — LRU promotion', () => {
  test('get() promotes hit to MRU; oldest evicts first at cap', () => {
    const cache = new RecentlyRemovedDocs(3);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    expect(cache.get(storedDocumentPath('a.md'))?.kind).toBe('renamed');
    cache.setRenamed(storedDocumentPath('d.md'), storedDocumentPath('D.md'));
    expect(cache.has(storedDocumentPath('b.md'))).toBe(false);
    expect(cache.has(storedDocumentPath('a.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('c.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('d.md'))).toBe(true);
  });

  test('re-set on existing key promotes to MRU and updates value', () => {
    const cache = new RecentlyRemovedDocs(2);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A1.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B1.md'));
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A2.md'));
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C1.md'));
    expect(cache.has(storedDocumentPath('b.md'))).toBe(false);
    const a = cache.get(storedDocumentPath('a.md'));
    expect(a).toMatchObject({ kind: 'renamed', newDocumentPath: 'A2.md' });
    expect(cache.has(storedDocumentPath('c.md'))).toBe(true);
  });

  test('multiple gets do not corrupt order beyond promotion', () => {
    const cache = new RecentlyRemovedDocs(3);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    cache.get(storedDocumentPath('a.md'));
    cache.get(storedDocumentPath('a.md'));
    cache.get(storedDocumentPath('a.md'));
    cache.setRenamed(storedDocumentPath('d.md'), storedDocumentPath('D.md'));
    expect(cache.has(storedDocumentPath('b.md'))).toBe(false);
    expect(cache.has(storedDocumentPath('a.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('c.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('d.md'))).toBe(true);
  });

  test('rename-then-delete on the same documentPath overwrites entry kind', () => {
    const cache = new RecentlyRemovedDocs(5);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setDeleted(storedDocumentPath('a.md'));
    expect(cache.get(storedDocumentPath('a.md'))?.kind).toBe('deleted');
    expect(cache.size).toBe(1);
  });
});

describe('RecentlyRemovedDocs — eviction telemetry', () => {
  test('eviction at cap fires onEviction once per evicted entry, naming the oldest', () => {
    const evicted: string[] = [];
    const cache = new RecentlyRemovedDocs(2, {
      onEviction: (documentPath) => evicted.push(documentPath),
    });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    expect(evicted).toEqual([]);
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    expect(evicted).toEqual(['a.md']);
    cache.setRenamed(storedDocumentPath('d.md'), storedDocumentPath('D.md'));
    expect(evicted).toEqual(['a.md', 'b.md']);
  });

  test('onSizeChange called after every set / delete with post-mutation size', () => {
    const sizes: number[] = [];
    const cache = new RecentlyRemovedDocs(2, { onSizeChange: (s) => sizes.push(s) });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    cache.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    cache.delete(storedDocumentPath('b.md'));
    expect(sizes).toEqual([1, 2, 2, 1]);
  });

  test('delete() that misses does not fire onSizeChange', () => {
    const sizes: number[] = [];
    const cache = new RecentlyRemovedDocs(5, { onSizeChange: (s) => sizes.push(s) });
    cache.delete(storedDocumentPath('never-existed.md'));
    expect(sizes).toEqual([]);
  });
});

describe('RecentlyRemovedDocs — boundary capacities', () => {
  test('capacity 0 disables caching; entries are immediately dropped', () => {
    const sizes: number[] = [];
    let evictions = 0;
    const cache = new RecentlyRemovedDocs(0, {
      onEviction: () => evictions++,
      onSizeChange: (s) => sizes.push(s),
    });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    cache.setDeleted(storedDocumentPath('b.md'));
    expect(cache.size).toBe(0);
    expect(cache.has(storedDocumentPath('a.md'))).toBe(false);
    expect(cache.get(storedDocumentPath('b.md'))).toBeUndefined();
    expect(evictions).toBe(0);
    expect(sizes).toEqual([0, 0]);
  });

  test('capacity 1 holds exactly one entry; every new set evicts the prior', () => {
    let evictions = 0;
    const cache = new RecentlyRemovedDocs(1, { onEviction: () => evictions++ });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    expect(cache.size).toBe(1);
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    expect(cache.size).toBe(1);
    expect(cache.has(storedDocumentPath('a.md'))).toBe(false);
    expect(cache.has(storedDocumentPath('b.md'))).toBe(true);
    expect(evictions).toBe(1);
  });

  test('default capacity is 10000 when not specified', () => {
    const cache = new RecentlyRemovedDocs();
    for (let i = 0; i < 50; i++)
      cache.setRenamed(storedDocumentPath(`k${i}.md`), storedDocumentPath(`v${i}.md`));
    expect(cache.size).toBe(50);
  });

  test('negative or fractional capacity is normalized to a non-negative integer', () => {
    const c1 = new RecentlyRemovedDocs(-5);
    c1.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    expect(c1.has(storedDocumentPath('a.md'))).toBe(false);

    const c2 = new RecentlyRemovedDocs(2.9);
    c2.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    c2.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('B.md'));
    c2.setRenamed(storedDocumentPath('c.md'), storedDocumentPath('C.md'));
    expect(c2.size).toBe(2);
  });
});

describe('RecentlyRemovedDocs — addedAt monotonicity', () => {
  test('addedAt reflects the now() value at set time, not at get', () => {
    let nowVal = 100;
    const cache = new RecentlyRemovedDocs(5, { now: () => nowVal });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A.md'));
    nowVal = 999;
    const entry = cache.get(storedDocumentPath('a.md'));
    expect(entry?.addedAt).toBe(100);
  });

  test('re-setting an entry refreshes addedAt', () => {
    let nowVal = 100;
    const cache = new RecentlyRemovedDocs(5, { now: () => nowVal });
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A1.md'));
    nowVal = 200;
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('A2.md'));
    const entry = cache.get(storedDocumentPath('a.md'));
    expect(entry?.addedAt).toBe(200);
  });
});

describe('RecentlyRemovedDocs — chain-walk-friendly read pattern', () => {
  test('multiple gets across a synthetic chain do not perturb the cache contract', () => {
    const cache = new RecentlyRemovedDocs(5);
    cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    cache.setRenamed(storedDocumentPath('B.md'), storedDocumentPath('C.md'));
    cache.setDeleted(storedDocumentPath('Z.md'));

    const a = cache.get(storedDocumentPath('A.md'));
    expect(a).toMatchObject({ kind: 'renamed', newDocumentPath: 'B.md' });
    const b = cache.get(storedDocumentPath('B.md'));
    expect(b).toMatchObject({ kind: 'renamed', newDocumentPath: 'C.md' });
    const z = cache.get(storedDocumentPath('Z.md'));
    expect(z?.kind).toBe('deleted');

    const a2 = cache.get(storedDocumentPath('A.md'));
    const b2 = cache.get(storedDocumentPath('B.md'));
    expect(a2).toEqual(a);
    expect(b2).toEqual(b);
  });
});

describe('RecentlyRemovedDocs — peek (non-promoting read)', () => {
  test('peek returns entry without promoting to MRU', () => {
    const cache = new RecentlyRemovedDocs(2);
    cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('A2.md'));
    cache.setDeleted(storedDocumentPath('B.md'));
    const peeked = cache.peek(storedDocumentPath('A.md'));
    expect(peeked).toMatchObject({ kind: 'renamed', newDocumentPath: 'A2.md' });
    cache.setDeleted(storedDocumentPath('C.md'));
    expect(cache.has(storedDocumentPath('A.md'))).toBe(false);
    expect(cache.has(storedDocumentPath('B.md'))).toBe(true);
    expect(cache.has(storedDocumentPath('C.md'))).toBe(true);
  });

  test('peek returns undefined for absent entries without side effects', () => {
    let sizeChanges = 0;
    const cache = new RecentlyRemovedDocs(10, { onSizeChange: () => sizeChanges++ });
    expect(cache.peek(storedDocumentPath('absent.md'))).toBeUndefined();
    expect(sizeChanges).toBe(0);
    expect(cache.size).toBe(0);
  });
});

describe('RecentlyRemovedDocs — renamedTo', () => {
  test('follows a rename chain to the name the document has now, without promoting', () => {
    const cache = new RecentlyRemovedDocs(3);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('c.md'));
    cache.setRenamed(storedDocumentPath('x.md'), storedDocumentPath('y.md'));
    expect(cache.renamedTo(storedDocumentPath('a.md'))).toBe('c.md');
    expect(cache.renamedTo(storedDocumentPath('b.md'))).toBe('c.md');
    cache.setRenamed(storedDocumentPath('z.md'), storedDocumentPath('w.md'));
    expect(cache.has(storedDocumentPath('a.md'))).toBe(false);
  });

  test('answers nothing for a name that was never renamed away', () => {
    const cache = new RecentlyRemovedDocs(10);
    cache.setDeleted(storedDocumentPath('gone.md'));
    expect(cache.renamedTo(storedDocumentPath('absent.md'))).toBeUndefined();
    expect(cache.renamedTo(storedDocumentPath('gone.md'))).toBeUndefined();
  });

  test('stops at a name deleted after the rename and leaves the caller to check it exists', () => {
    const cache = new RecentlyRemovedDocs(10);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
    cache.setDeleted(storedDocumentPath('b.md'));
    expect(cache.renamedTo(storedDocumentPath('a.md'))).toBe('b.md');
  });

  test('answers nothing for a rename cycle', () => {
    const cache = new RecentlyRemovedDocs(10);
    cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
    cache.setRenamed(storedDocumentPath('b.md'), storedDocumentPath('a.md'));
    expect(cache.renamedTo(storedDocumentPath('a.md'))).toBeUndefined();
  });
});

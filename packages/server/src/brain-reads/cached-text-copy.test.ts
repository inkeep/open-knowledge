import { describe, expect, it } from 'vitest';
import { createCachedBrainTextCopy } from './cached-text-copy.ts';

const v = (seq: number) => ({ epoch: 'e', seq });

function underlying(texts: Record<string, string>) {
  const reads: string[] = [];
  let release = () => {};
  let gate: Promise<void> | undefined;
  return {
    reads,
    hold() {
      ({ promise: gate, resolve: release } = Promise.withResolvers<void>());
    },
    release: () => release(),
    copy: {
      async read(documentId: string, version: { epoch: string; seq: number }) {
        reads.push(`${documentId}@${version.seq}`);
        await gate;
        return texts[`${documentId}@${version.seq}`];
      },
    },
  };
}

describe('createCachedBrainTextCopy', () => {
  it('caches a version on its second read and serves later reads from the cache', async () => {
    const u = underlying({ 'a@1': 'one' });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 4096 });
    expect(await cache.read('a', v(1))).toBe('one');
    expect(cache.stats()).toMatchObject({ entries: 0, deferred: 1 });
    expect(await cache.read('a', v(1))).toBe('one');
    expect(await cache.read('a', v(1))).toBe('one');
    expect(u.reads).toEqual(['a@1', 'a@1']);
    expect(cache.stats()).toMatchObject({ hits: 1, loads: 2, entries: 1 });
  });

  it('a one-pass scan does not push out a page that keeps being read', async () => {
    const texts: Record<string, string> = { 'hot@1': 'hot!' };
    for (let index = 0; index < 60; index++) texts[`p${index}@1`] = 'scan';
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 2048 });
    await cache.read('hot', v(1));
    await cache.read('hot', v(1));
    for (let index = 0; index < 60; index++) await cache.read(`p${index}`, v(1));
    u.reads.length = 0;
    expect(await cache.read('hot', v(1))).toBe('hot!');
    expect(u.reads).toEqual([]);
  });

  it('a long scan does not push out a page that is read again during it', async () => {
    const texts: Record<string, string> = { 'hot@1': 'hot!' };
    for (let index = 0; index < 500; index++) texts[`p${index}@1`] = 'scan';
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 2048 });
    await cache.read('hot', v(1));
    await cache.read('hot', v(1));
    for (let index = 0; index < 500; index++) {
      await cache.read(`p${index}`, v(1));
      if (index % 10 === 0) await cache.read('hot', v(1));
    }
    expect(u.reads.filter((read) => read === 'hot@1')).toEqual(['hot@1', 'hot@1']);
  });

  it('never caches a miss, so a later version that arrives is read', async () => {
    const texts: Record<string, string> = {};
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 1024 });
    expect(await cache.read('a', v(2))).toBeUndefined();
    texts['a@2'] = 'two';
    expect(await cache.read('a', v(2))).toBe('two');
  });

  it('evicts the least recently used text to stay within its byte budget', async () => {
    const u = underlying({
      'a@1': 'a'.repeat(1000),
      'b@1': 'b'.repeat(1000),
      'c@1': 'c'.repeat(1000),
    });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 3200 });
    for (const id of ['a', 'a', 'b', 'b', 'a', 'c', 'c']) await cache.read(id, v(1));
    u.reads.length = 0;
    await cache.read('a', v(1));
    await cache.read('b', v(1));
    expect(u.reads).toEqual(['b@1']);
    expect(cache.stats().bytes).toBeLessThanOrEqual(3200);
  });

  it('refuses a text larger than the whole budget before it counts as a first read', async () => {
    const u = underlying({ 'a@1': 'too long' });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 4 });
    for (let read = 0; read < 3; read++) expect(await cache.read('a', v(1))).toBe('too long');
    expect(u.reads).toEqual(['a@1', 'a@1', 'a@1']);
    expect(cache.stats()).toMatchObject({ entries: 0, deferred: 0 });
  });

  it('counts text whose characters all fit in one byte at one byte each, and wider text at two', async () => {
    const u = underlying({
      'a@1': 'x'.repeat(100),
      'b@1': 'é'.repeat(100),
      'c@1': '中'.repeat(100),
    });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 64 * 1024 });
    const cost = async (id: string) => {
      const before = cache.stats().bytes;
      await cache.read(id, v(1));
      await cache.read(id, v(1));
      return cache.stats().bytes - before;
    };
    const ascii = await cost('a');
    expect(await cost('b')).toBe(ascii);
    expect(await cost('c')).toBe(ascii + 100);
    expect(ascii).toBeLessThan(200);
  });

  it('refuses a text that fits the whole budget but not the share left for text', async () => {
    const u = underlying({ 'a@1': 'x'.repeat(1480) });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 1600 });
    for (let read = 0; read < 3; read++) await cache.read('a', v(1));
    expect(u.reads).toEqual(['a@1', 'a@1', 'a@1']);
    expect(cache.stats()).toMatchObject({ bytes: 0, entries: 0, hits: 0, deferred: 0 });
  });

  it('keeps the first-read window within the budget however many pages are read once', async () => {
    const texts: Record<string, string> = { 'big@1': 'x'.repeat(2000) };
    for (let index = 0; index < 500; index++) texts[`p${index}@1`] = 'x';
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 16 * 1024 });
    for (let index = 0; index < 500; index++) {
      await cache.read(`p${index}`, v(1));
      expect(cache.stats().bytes).toBeLessThanOrEqual(16 * 1024);
    }
    expect(cache.stats()).toMatchObject({ entries: 0, deferred: 500 });
    await cache.read('big', v(1));
    await cache.read('big', v(1));
    expect(cache.stats()).toMatchObject({ entries: 1, deferred: 501 });
    expect(cache.stats().bytes).toBeLessThanOrEqual(16 * 1024);
  });

  it('holds 44 MiB of plain text read twice within a 48 MiB budget', async () => {
    const mebibyte = 'x'.repeat(1024 * 1024);
    const texts: Record<string, string> = {};
    for (let index = 0; index < 44; index++) texts[`p${index}@1`] = mebibyte;
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 48 * 1024 * 1024 });
    for (let pass = 0; pass < 2; pass++)
      for (let index = 0; index < 44; index++) await cache.read(`p${index}`, v(1));
    u.reads.length = 0;
    for (let index = 0; index < 44; index++) await cache.read(`p${index}`, v(1));
    expect(u.reads).toEqual([]);
    expect(cache.stats()).toMatchObject({ entries: 44, hits: 44 });
    expect(cache.stats().bytes).toBeLessThanOrEqual(48 * 1024 * 1024);
  });

  it('caches every page of a repeatedly scanned brain that fits its byte budget', async () => {
    const texts: Record<string, string> = {};
    for (let index = 0; index < 40; index++) texts[`p${index}@1`] = 'x';
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 8 * 1024 });
    for (let pass = 0; pass < 2; pass++)
      for (let index = 0; index < 40; index++) await cache.read(`p${index}`, v(1));
    u.reads.length = 0;
    for (let index = 0; index < 40; index++) expect(await cache.read(`p${index}`, v(1))).toBe('x');
    expect(u.reads).toEqual([]);
    expect(cache.stats().entries).toBe(40);
  });

  it('caches a repeatedly scanned brain again after every page moves to a new version', async () => {
    const texts: Record<string, string> = {};
    for (let index = 0; index < 90; index++) {
      texts[`p${index}@1`] = 'x';
      texts[`p${index}@2`] = 'y';
    }
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 8 * 1024 });
    for (let pass = 0; pass < 2; pass++)
      for (let index = 0; index < 90; index++) await cache.read(`p${index}`, v(1));
    expect(cache.stats().entries).toBe(90);
    for (let pass = 0; pass < 3; pass++)
      for (let index = 0; index < 90; index++) await cache.read(`p${index}`, v(2));
    u.reads.length = 0;
    for (let index = 0; index < 90; index++) expect(await cache.read(`p${index}`, v(2))).toBe('y');
    expect(u.reads).toEqual([]);
    expect(cache.stats().bytes).toBeLessThanOrEqual(8 * 1024);
  });

  it('forgets the oldest first read once its window is full', async () => {
    const u = underlying({ 'a@1': 'a', 'b@1': 'b' });
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 100 });
    for (const id of ['a', 'b', 'a', 'a', 'a']) await cache.read(id, v(1));
    expect(u.reads).toEqual(['a@1', 'b@1', 'a@1', 'a@1']);
    expect(cache.stats()).toMatchObject({ entries: 1, hits: 1, deferred: 3 });
  });

  it('keeps the first-read window and the cached text within one byte budget', async () => {
    const texts: Record<string, string> = { 'early@1': 'e' };
    for (let index = 0; index < 20; index++) texts[`h${index}@1`] = 'x';
    for (let index = 0; index < 500; index++) texts[`p${index}@1`] = 'x';
    const u = underlying(texts);
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 32 * 1024 });
    for (let pass = 0; pass < 2; pass++)
      for (let index = 0; index < 20; index++) await cache.read(`h${index}`, v(1));
    const cachedBytes = cache.stats().bytes;
    await cache.read('early', v(1));
    for (let index = 0; index < 500; index++) {
      await cache.read(`p${index}`, v(1));
      expect(cache.stats().bytes).toBeLessThanOrEqual(32 * 1024);
    }
    expect(cache.stats().bytes).toBeGreaterThan(cachedBytes);
    await cache.read('early', v(1));
    expect(cache.stats().entries).toBe(20);
  });

  it('shares one underlying read between concurrent readers of a version', async () => {
    const u = underlying({ 'a@1': 'one' });
    u.hold();
    const cache = createCachedBrainTextCopy(u.copy, { maxBytes: 1024 });
    const both = Promise.all([cache.read('a', v(1)), cache.read('a', v(1))]);
    u.release();
    expect(await both).toEqual(['one', 'one']);
    expect(u.reads).toEqual(['a@1']);
  });
});

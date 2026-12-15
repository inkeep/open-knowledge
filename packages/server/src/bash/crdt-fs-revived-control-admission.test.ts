import { describe, expect, test } from 'vitest';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

describe.each(['.md', '.mdx'])('revived-file %s admission', (extension) => {
  test('refuses incoming controls written through a revived opaque file', async () => {
    const store = memoryStore({ 'opaque.txt': 'Original.' });
    const fs = new CrdtFileSystem(store);
    await fs.rm('opaque.txt');
    await fs.writeFile('opaque.txt', 'New\u001f text.');
    const before = fs.stagedChanges();
    await expect(fs.cp('opaque.txt', `target${extension}`)).rejects.toThrow();
    expect(fs.stagedChanges()).toEqual(before);
    expect(store.refusals.entries()).toContainEqual(
      expect.objectContaining({ code: 'invalid-markdown-content' }),
    );
  });

  test('refuses incoming controls copied into a revived destination before a Markdown move', async () => {
    const store = memoryStore({ 'destination.txt': 'Original.' });
    const fs = new CrdtFileSystem(store);
    await fs.writeFile('incoming.txt', 'New\u001f text.');
    await fs.rm('destination.txt');
    await fs.cp('incoming.txt', 'destination.txt');
    const before = fs.stagedChanges();
    await expect(fs.mv('destination.txt', `target${extension}`)).rejects.toThrow();
    expect(fs.stagedChanges()).toEqual(before);
    expect(store.refusals.entries()).toContainEqual(
      expect.objectContaining({ code: 'invalid-markdown-content' }),
    );
  });

  test('refuses historical controls when a revived opaque destination converts to Markdown', async () => {
    const historical = 'Historical\u001f text.';
    const store = memoryStore({ 'historical.md': historical, 'destination.txt': 'Original.' });
    const fs = new CrdtFileSystem(store);
    await fs.rm('destination.txt');
    await fs.cp('historical.md', 'destination.txt');
    const before = fs.stagedChanges();
    await expect(fs.mv('destination.txt', `target${extension}`)).rejects.toThrow();
    expect(store.refusals.entries().at(-1)?.code).toBe('invalid-markdown-content');
    expect(fs.stagedChanges()).toEqual(before);
    expect(await fs.readFile('destination.txt')).toBe(historical);
  });
});

describe.each(['.md', '.mdx'])('move-overwrite %s admission', (extension) => {
  describe.each([false, true])('revived destination %s', (revived) => {
    test.each(['cp', 'mv'] as const)(
      'refuses incoming controls after an opaque move followed by %s',
      async (operation) => {
        const store = memoryStore({ 'destination.txt': 'Original.' });
        const fs = new CrdtFileSystem(store);
        await fs.writeFile('incoming.txt', 'New\u001f text.');
        if (revived) await fs.rm('destination.txt');
        await fs.mv('incoming.txt', 'destination.txt');
        expect(await fs.readFile('destination.txt')).toBe('New\u001f text.');
        const before = fs.stagedChanges();
        await expect(fs[operation]('destination.txt', `target${extension}`)).rejects.toThrow();
        expect(fs.stagedChanges()).toEqual(before);
        expect(store.refusals.entries()).toContainEqual(
          expect.objectContaining({ code: 'invalid-markdown-content' }),
        );
      },
    );

    test('historical bytes overwrite opaque text but cannot convert back to Markdown unchecked', async () => {
      const historical = 'Historical\u001f text.';
      const store = memoryStore({ 'historical.md': historical, 'destination.txt': 'Original.' });
      const fs = new CrdtFileSystem(store);
      await fs.writeFile('destination.txt', 'New\u001f text.');
      if (revived) await fs.rm('destination.txt');
      await fs.mv('historical.md', 'destination.txt');
      expect(store.refusals.entries()).toEqual([]);
      const before = fs.stagedChanges();
      await expect(fs.cp('destination.txt', `target${extension}`)).rejects.toThrow();
      expect(store.refusals.entries().at(-1)?.code).toBe('invalid-markdown-content');
      expect(fs.stagedChanges()).toEqual(before);
      expect(await fs.readFile('destination.txt')).toBe(historical);
    });

    test('clean bytes overwrite opaque text and convert to Markdown unchanged', async () => {
      const clean = 'Clean\t text.\r\n';
      const store = memoryStore({ 'destination.txt': 'Original.' });
      const fs = new CrdtFileSystem(store);
      await fs.writeFile('destination.txt', 'New\u001f text.');
      await fs.writeFile('clean.txt', clean);
      if (revived) await fs.rm('destination.txt');
      await fs.mv('clean.txt', 'destination.txt');
      await fs.cp('destination.txt', `target${extension}`);
      expect(await fs.readFile(`target${extension}`)).toBe(clean);
      expect(store.refusals.entries()).toEqual([]);
    });
  });
});

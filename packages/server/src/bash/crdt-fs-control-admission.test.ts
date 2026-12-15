import { describe, expect, test } from 'vitest';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

const excluded = Array.from({ length: 32 }, (_, code) => code).filter(
  (code) => ![9, 10, 13].includes(code),
);
const original = '# Existing\n\nExact target.\n';
const allowed = 'Tab\t LF\n CR\r CRLF\r\nPrintable \\u0000 \\u001F 😀\u007f\u0080\u009f';

describe.each(['.md', '.mdx'])('%s CRDT filesystem Markdown admission', (extension) => {
  describe.each(['write', 'append'] as const)('%s incoming text', (operation) => {
    test.each(excluded)('refuses literal C0 %i without staging any mutation', async (code) => {
      for (const existing of [false, true]) {
        const path = `admission${extension}`;
        const store = memoryStore(existing ? { [path]: original } : {});
        const fs = new CrdtFileSystem(store);
        const before = fs.stagedChanges();
        const content = `x😀${String.fromCharCode(code)}private-tail`;
        const failure = await (operation === 'write'
          ? fs.writeFile(path, content)
          : fs.appendFile(path, content)
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect.soft(failure).toBeInstanceOf(Error);
        expect.soft(store.refusals.entries()).not.toHaveLength(0);
        expect.soft(fs.stagedChanges()).toEqual(before);
        if (existing) expect.soft(await fs.readFile(path)).toBe(original);
      }
    });

    test('preserves admitted incoming text exactly', async () => {
      const path = `allowed${extension}`;
      const fs = new CrdtFileSystem(memoryStore({ [path]: original }));
      if (operation === 'write') await fs.writeFile(path, allowed);
      else await fs.appendFile(path, allowed);
      expect(await fs.readFile(path)).toBe(operation === 'write' ? allowed : original + allowed);
    });

    test.each([
      [1, 0, 'invalid-markdown-content'],
      [0, 1, 'binary-unsupported'],
      [31, 0, 'invalid-markdown-content'],
    ] as const)('classifies the first excluded byte %i before %i', async (first, second, code) => {
      const path = `mixed${extension}`;
      const store = memoryStore({ [path]: original });
      const fs = new CrdtFileSystem(store);
      const content = `x😀${String.fromCharCode(first)}private-tail${String.fromCharCode(second)}`;
      await expect(
        operation === 'write' ? fs.writeFile(path, content) : fs.appendFile(path, content),
      ).rejects.toBeInstanceOf(Error);
      const refusal = store.refusals.entries().at(-1);
      expect(refusal?.code).toBe(code);
      expect(refusal?.detail).toContain(`U+${first.toString(16).toUpperCase().padStart(4, '0')}`);
      expect(refusal?.detail).toContain('offset 3');
      expect(refusal?.detail).not.toContain('private-tail');
      expect(fs.stagedChanges().wrote).toEqual([]);
      expect(await fs.readFile(path)).toBe(original);
    });
  });

  test('reads historical controls untouched and allows a fully clean rewrite', async () => {
    const path = `historical${extension}`;
    const historical = `Before ${String.fromCharCode(0, 1, 31)} after.\r\n`;
    const fs = new CrdtFileSystem(memoryStore({ [path]: historical }));
    expect(await fs.readFile(path)).toBe(historical);
    expect(fs.stagedChanges().wrote).toEqual([]);
    await fs.writeFile(path, allowed);
    expect(await fs.readFile(path)).toBe(allowed);
  });
});

describe.each(['cp', 'mv'] as const)(
  '%s opaque-to-Markdown admission after append',
  (operation) => {
    test.each(['.md', '.mdx'])(
      'refuses newly supplied controls after a clean append: %s',
      async (ext) => {
        const store = memoryStore({});
        const fs = new CrdtFileSystem(store);
        const unsafe = `Before ${String.fromCharCode(1)} after.`;
        await fs.writeFile('opaque.txt', unsafe);
        await fs.appendFile('opaque.txt', ' Clean append.');
        const before = fs.stagedChanges();
        await expect(fs[operation]('opaque.txt', `target${ext}`)).rejects.toBeInstanceOf(Error);
        expect(store.refusals.entries().at(-1)?.code).toBe('invalid-markdown-content');
        expect(fs.stagedChanges()).toEqual(before);
        expect(await fs.readFile('opaque.txt')).toBe(`${unsafe} Clean append.`);
      },
    );

    test.each(['.md', '.mdx'])(
      'refuses stored opaque controls converted to Markdown after a clean append: %s',
      async (ext) => {
        const historical = `Before ${String.fromCharCode(1)} after.`;
        const store = memoryStore({ 'opaque.txt': historical });
        const fs = new CrdtFileSystem(store);
        await fs.appendFile('opaque.txt', ' Clean append.');
        const before = fs.stagedChanges();
        await expect(fs[operation]('opaque.txt', `target${ext}`)).rejects.toBeInstanceOf(Error);
        expect(store.refusals.entries().at(-1)?.code).toBe('invalid-markdown-content');
        expect(fs.stagedChanges()).toEqual(before);
        expect(await fs.readFile('opaque.txt')).toBe(`${historical} Clean append.`);
      },
    );
  },
);

test.each(['script.py', 'data.txt', 'source.ts', 'backup.md.bak'])(
  'keeps non-Markdown text controls opaque: %s',
  async (path) => {
    const content = String.fromCharCode(...excluded.filter((code) => code !== 0));
    const fs = new CrdtFileSystem(memoryStore({}));
    await fs.writeFile(path, content);
    expect(await fs.readFile(path)).toBe(content);
  },
);

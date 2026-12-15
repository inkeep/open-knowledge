import { latin1FromBytes } from 'just-bash';
import { Bash, InMemoryFs, MountableFs } from 'just-bash/browser';
import { expect, test } from 'vitest';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

function withoutReadFileBytes(fs: InMemoryFs): InMemoryFs {
  return new Proxy(fs, {
    has: (target, key) => key !== 'readFileBytes' && Reflect.has(target, key),
    get: (target, key) => {
      if (key === 'readFileBytes') return undefined;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test.each([8191, 8192, 8193, 16385])(
  'stdin preserves UTF-8 bytes across a conversion boundary at %i',
  async (length) => {
    const source = `${'a'.repeat(length)}é😀漢字\t\n`;
    const fs = new InMemoryFs();
    const bash = new Bash({ fs });
    expect(await bash.exec('cat > /output', { stdin: source })).toMatchObject({ exitCode: 0 });
    expect(await fs.readFileBuffer('/output')).toEqual(new Uint8Array(Buffer.from(source)));
  },
);

test('file reads preserve all byte values across conversion chunks', async () => {
  const expected = Uint8Array.from({ length: 32769 }, (_, index) => index % 256);
  const source = new InMemoryFs();
  await source.writeFile('/input.bin', expected);
  const mounted = withoutReadFileBytes(source);
  expect('readFileBytes' in mounted).toBe(false);
  const fs = new MountableFs({ mounts: [{ mountPoint: '/workspace', filesystem: mounted }] });
  const bash = new Bash({ fs });
  const result = await bash.exec('cat /workspace/input.bin > /output');
  expect(result, result.stderr).toMatchObject({ exitCode: 0 });
  expect(await fs.readFileBuffer('/output')).toEqual(expected);
});

test.each([false, true])(
  'file reads preserve multibyte text across conversion chunks with native byte reader %s',
  async (native) => {
    const expected = new Uint8Array(Buffer.from(`${'a'.repeat(32760)}é😀漢字\n`));
    const cloud = new CrdtFileSystem(
      memoryStore({}, [], {
        assets: {
          'input.csv': { byteLength: expected.length, bytes: expected, contentType: 'text/csv' },
        },
      }),
    );
    if (!native) Object.defineProperty(cloud, 'readFileBytes', { value: undefined });
    const fs = new MountableFs({ mounts: [{ mountPoint: '/workspace', filesystem: cloud }] });
    const bash = new Bash({ fs });
    const result = await bash.exec('cat /workspace/input.csv > /output');
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    expect(await fs.readFileBuffer('/output')).toEqual(expected);
  },
);

test('byte reads preserve multibyte text in a nonzero-offset asset view', async () => {
  const expected = new Uint8Array(Buffer.from('é😀漢字\tcsv,é\n'));
  const backing = new Uint8Array(expected.length + 4).fill(99);
  backing.set(expected, 2);
  const bytes = backing.subarray(2, 2 + expected.length);
  const cloud = new CrdtFileSystem(
    memoryStore({}, [], {
      assets: { 'bytes.csv': { byteLength: bytes.length, bytes, contentType: 'text/csv' } },
    }),
  );
  const result = await cloud.readFileBytes('/bytes.csv');
  expect(Array.from(latin1FromBytes(result), (character) => character.charCodeAt(0))).toEqual([
    ...expected,
  ]);
});

test.each([
  ['empty', ''],
  ['ASCII', '# Notes\n\n\tplain text\n'],
  ['Unicode', 'é😀漢字\ufeff\t\n'],
  ['chunk boundary', `${'a'.repeat(8193)}é😀漢字`],
])('byte reads preserve document bytes: %s', async (_, source) => {
  const cloud = new CrdtFileSystem(memoryStore({ 'input.md': source }));
  expect(latin1FromBytes(await cloud.readFileBytes('/input.md'))).toBe(
    Buffer.from(source).toString('latin1'),
  );
  const fs = new MountableFs({ mounts: [{ mountPoint: '/workspace', filesystem: cloud }] });
  const result = await new Bash({ fs }).exec('cat /workspace/input.md > /output');
  expect(result, result.stderr).toMatchObject({ exitCode: 0 });
  expect(await fs.readFileBuffer('/output')).toEqual(new Uint8Array(Buffer.from(source)));
});

test.each([
  ['missing.csv', 'ENOENT'],
  ['folder', 'EISDIR'],
  ['image.png', 'EACCES'],
  ['pending.csv', 'EACCES'],
  ['failed.csv', 'EACCES'],
])('byte reads preserve the policy/error for %s', async (path, code) => {
  const store = memoryStore({}, ['folder'], {
    assets: {
      'image.png': { byteLength: 256, bytes: Uint8Array.from({ length: 256 }, (_, i) => i) },
      'pending.csv': { byteLength: 3, state: 'uploading' },
      'failed.csv': { byteLength: 3, content: 'abc' },
    },
    failingAssetReads: ['failed.csv'],
  });
  const cloud = new CrdtFileSystem(store);
  await expect(cloud.readFileBytes(`/${path}`)).rejects.toMatchObject({ code });
  if (path === 'image.png') {
    expect(store.calls.assetReads).toBe(0);
    expect(cloud.assetReads()).toEqual([{ path, outcome: 'binary', type: 'image/png', size: 256 }]);
  }
});

test('byte reads retain the asset read budget', async () => {
  const store = memoryStore({}, [], { assets: { 'input.csv': { byteLength: 3, content: 'abc' } } });
  const cloud = new CrdtFileSystem({ ...store, readBudget: { files: 1, bytes: 2 } });
  await expect(cloud.readFileBytes('/input.csv')).rejects.toMatchObject({ code: 'EDQUOT' });
  expect(store.calls.assetReads).toBe(0);
  expect(store.refusals.entries()).toEqual([
    expect.objectContaining({ code: 'exec-budget-exceeded', path: 'input.csv' }),
  ]);
});

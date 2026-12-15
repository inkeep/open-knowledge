import { lstatSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ImportedFile } from './inventory.ts';

const workers = vi.hoisted(() => ({ startFails: false, started: 0, pageLstats: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: ((path: string, options?: never) => {
      if (String(path).endsWith('.md')) workers.pageLstats.push(String(path));
      return actual.lstat(path, options);
    }) as typeof actual.lstat,
  };
});

vi.mock('node:worker_threads', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:worker_threads')>();
  class CountedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      if (workers.startFails) throw new Error('Worker threads are unavailable');
      super(...args);
      workers.started++;
    }
  }
  return { ...actual, Worker: CountedWorker };
});

let folder: string;
const filter = { isExcluded: () => false, isDirExcluded: () => false };

beforeEach(async () => {
  vi.resetModules();
  workers.started = 0;
  folder = await mkdtemp(join(tmpdir(), 'ok-inventory-reuse-'));
  await mkdir(join(folder, 'nested'));
  await writeFile(join(folder, 'kept.md'), '# Kept\n');
  await writeFile(join(folder, 'nested/saved.md'), '# Before\n');
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function reuseScenario(): Promise<string[]> {
  const { fileSignature, identifyRoot, inventoryImportedDocs } = await import('./inventory.ts');
  const root = await identifyRoot(folder);
  const first = await Array.fromAsync(inventoryImportedDocs(root, filter));
  const cache = new Map(first.map((file) => [file.relPath, file]));
  const probed = new Map<string, string>();
  await writeFile(join(folder, 'nested/saved.md'), '# Saved in place\n');
  workers.pageLstats.length = 0;

  const second = await Array.fromAsync(
    inventoryImportedDocs(root, filter, {
      reuse: (relPath, stat) => {
        probed.set(relPath, fileSignature(stat));
        const hit = cache.get(relPath);
        return hit?.signature === fileSignature(stat) ? hit : undefined;
      },
    }),
  );

  const current = (relPath: string) =>
    fileSignature(lstatSync(join(folder, relPath), { bigint: true }));
  expect(Object.fromEntries(probed)).toEqual({
    'kept.md': current('kept.md'),
    'nested/saved.md': current('nested/saved.md'),
  });
  const byPath = new Map(second.map((file) => [file.relPath, file]));
  expect(byPath.get('kept.md')).toBe(cache.get('kept.md'));
  expect(byPath.get('nested/saved.md')).not.toBe(cache.get('nested/saved.md'));
  expect(Buffer.from(byPath.get('nested/saved.md')?.bytes ?? []).toString()).toBe(
    '# Saved in place\n',
  );
  return workers.pageLstats.filter((path) => path.endsWith('kept.md'));
}

test('a pass that may reuse its last reads stats each page in the stat worker and rereads a page saved in place', async () => {
  workers.startFails = false;
  expect(await reuseScenario()).toEqual([]);
  expect(workers.started).toBe(1);
});

test('a folder walked again reuses its unchanged pages in folder order, but holds a page that became hard-linked and rereads one that became shadowed', async () => {
  workers.startFails = false;
  const { identifyRoot, inventoryImportedDocs } = await import('./inventory.ts');
  for (let index = 0; index < 12; index++)
    await writeFile(join(folder, `a-${String(index).padStart(2, '0')}.md`), `# Page ${index}\n`);
  await writeFile(join(folder, 'com1.md'), '# Device name\n');
  await writeFile(join(folder, 'z-linked.md'), '# Linked\n');
  await writeFile(join(folder, 'z-note.md'), '# Note\n');
  const root = await identifyRoot(folder);
  const walk = async (reuse?: (relPath: string) => ImportedFile | undefined) => {
    const events: string[] = [];
    const files: ImportedFile[] = [];
    for await (const file of inventoryImportedDocs(root, filter, {
      nameRules: 'windows',
      onHeldName: (relPath, hazard, _entry) => {
        events.push(`${hazard} ${relPath}`);
      },
      ...(reuse === undefined ? {} : { reuse }),
    })) {
      events.push(`yield ${file.relPath}`);
      files.push(file);
    }
    return { events, files };
  };
  const first = await walk();
  const cache = new Map(first.files.map((file) => [file.relPath, file]));
  const elsewhere = await mkdtemp(join(tmpdir(), 'ok-inventory-reuse-link-'));
  try {
    await link(join(folder, 'z-linked.md'), join(elsewhere, 'z-linked.md'));
    await writeFile(join(folder, 'z-note.mdx'), '# Note\n');

    workers.pageLstats.length = 0;
    const second = await walk((relPath) => cache.get(relPath));

    expect(workers.started).toBe(1);
    expect(workers.pageLstats.filter((path) => /a-\d\d\.md$/.test(path))).toEqual([]);
    expect(second.events).toEqual([
      ...first.events.map((event) =>
        event === 'yield z-linked.md' ? 'hard-link z-linked.md' : event,
      ),
      'yield z-note.mdx',
    ]);
    expect(
      second.files.filter((file) => file !== cache.get(file.relPath)).map((file) => file.relPath),
    ).toEqual(['z-note.md', 'z-note.mdx']);
    expect(second.files.find((file) => file.relPath === 'z-note.md')?.shadowed).toBe(true);
  } finally {
    await rm(elsewhere, { recursive: true, force: true });
  }
});

test('when the stat worker cannot start, each page gets its own lstat and a page saved in place is still reread', async () => {
  workers.startFails = true;
  expect(await reuseScenario()).toHaveLength(1);
  expect(workers.started).toBe(0);
});

import { execFileSync } from 'node:child_process';
import { lstatSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createContentFilter } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import {
  assertRootIdentity,
  type BrainFolderGone,
  countImportedDocs,
  type HeldEntryReason,
  type ImportedFile,
  InventoryChangedError,
  identifyRoot,
  inventoryImportedDocs,
  landedFileIdentity,
  type RootIdentity,
  recordedBirth,
  sameRootFolder,
} from './inventory.ts';

setFlagsFromString('--expose_gc');
const collectGarbage = runInNewContext('gc') as () => void;

let folder: string;
const filter = {
  isExcluded: (path: string) => path.startsWith('ignored/'),
  isDirExcluded: (path: string) => path === 'ignored',
};
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-import-inventory-'));
});
afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function inventory() {
  return Array.fromAsync(inventoryImportedDocs(await identifyRoot(folder), filter));
}

test('captures exact UTF-8 bytes including BOM and CRLF, excluding ignored files and assets', async () => {
  await mkdir(join(folder, 'nested'));
  await mkdir(join(folder, 'ignored'));
  await writeFile(join(folder, 'nested/note.mdx'), '\uFEFF# source\r\n');
  await writeFile(join(folder, 'ignored/note.md'), 'ignored');
  await writeFile(join(folder, 'asset.png'), 'asset');
  const files = await inventory();
  expect(files).toHaveLength(1);
  expect(files[0]?.relPath).toBe('nested/note.mdx');
  expect(Buffer.from(files[0]?.bytes ?? []).toString()).toBe('\uFEFF# source\r\n');
});

test('yields a same-stem markdown and mdx pair side by side', async () => {
  await writeFile(join(folder, 'note.md'), 'one');
  await writeFile(join(folder, 'note.mdx'), 'two');
  await writeFile(join(folder, 'other.md'), 'three');
  expect((await inventory()).map((entry) => entry.relPath)).toEqual([
    'note.md',
    'note.mdx',
    'other.md',
  ]);
});

test('an uppercase page suffix and its text sibling both appear without changing either path', async () => {
  await writeFile(join(folder, 'LICENSE'), '\uFEFFplain\r\ntext');
  await writeFile(join(folder, 'LICENSE.MD'), '# License\r\n');
  const root = await identifyRoot(folder);
  const files = await inventory();
  expect(
    files.map((entry) => ({
      relPath: entry.relPath,
      bytes: Buffer.from(entry.bytes).toString(),
    })),
  ).toEqual([
    { relPath: 'LICENSE', bytes: '\uFEFFplain\r\ntext' },
    { relPath: 'LICENSE.MD', bytes: '# License\r\n' },
  ]);
  expect(await countImportedDocs(root, filter)).toBe(2);
});

test('a mixed-case mdx suffix and an uppercase markdown suffix with the same stem both appear', async () => {
  await writeFile(join(folder, 'guide.MD'), 'markdown');
  await writeFile(join(folder, 'guide.MdX'), 'mdx');
  expect((await inventory()).map((entry) => entry.relPath)).toEqual(['guide.MD', 'guide.MdX']);
});

test('a document, file or folder whose name the host cannot keep is held with its reason and the files it covers, and the rest is inventoried and counted', async () => {
  for (const dir of ['con', 'dir.', 'kept']) await mkdir(join(folder, dir));
  for (const file of ['What?.md', 'aux.md', 'con/page.md', 'dir./page.md', 'kept/page.md', 'ok.md'])
    await writeFile(join(folder, file), '# page');
  await writeFile(join(folder, 'nul.png'), 'asset');
  await writeFile(join(folder, 'logo.png'), 'asset');
  const root = await identifyRoot(folder);
  const held: [string, HeldEntryReason, string, number][] = [];
  const others: string[] = [];
  const files = await Array.fromAsync(
    inventoryImportedDocs(root, filter, {
      onOtherFile: (relPath) => others.push(relPath),
      onHeldName: (relPath, hazard, { kind, fileIdentities }) =>
        held.push([relPath, hazard, kind, fileIdentities.length]),
      nameRules: 'windows',
    }),
  );
  expect(files.map((file) => file.relPath)).toEqual(['kept/page.md', 'ok.md']);
  expect(others).toEqual(['logo.png']);
  expect(held.sort()).toEqual([
    ['What?.md', 'reserved-character', 'document', 1],
    ['aux.md', 'device-name', 'document', 1],
    ['con', 'device-name', 'folder', 1],
    ['dir.', 'trailing-dot-or-space', 'folder', 1],
    ['nul.png', 'device-name', 'file', 1],
  ]);
  expect(await countImportedDocs(root, filter, new Set(), 'windows')).toBe(2);
  expect(await countImportedDocs(root, filter)).toBe(6);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a held folder that cannot be read in full reports the first path that failed and its error code',
  async () => {
    await mkdir(join(folder, 'dir./locked'), { recursive: true });
    await writeFile(join(folder, 'dir./page.md'), '# page');
    await chmod(join(folder, 'dir./locked'), 0o000);
    try {
      const held: unknown[] = [];
      await Array.fromAsync(
        inventoryImportedDocs(await identifyRoot(folder), filter, {
          onHeldName: (relPath, _hazard, { fileIdentities, unreadable }) =>
            held.push([relPath, fileIdentities.length, unreadable]),
          nameRules: 'windows',
        }),
      );
      expect(held).toEqual([['dir.', 1, { relPath: 'dir./locked', code: 'EACCES' }]]);
    } finally {
      await chmod(join(folder, 'dir./locked'), 0o755);
    }
  },
);

test('names that fold to the same portable key are all held naming each other, unless one is stored, which keeps', async () => {
  const dotless = '\u0131.md';
  await writeFile(join(folder, 'i.md'), 'one');
  await writeFile(join(folder, dotless), 'two');
  await writeFile(join(folder, 'other.md'), 'three');
  const root = await identifyRoot(folder);
  const walk = async (isStored?: (relPath: string) => boolean) => {
    const held: unknown[] = [];
    const files = await Array.fromAsync(
      inventoryImportedDocs(root, filter, {
        onHeldName: (relPath, hazard, { kind, fileIdentities, clashesWith }) =>
          held.push([relPath, hazard, kind, fileIdentities.length, clashesWith]),
        ...(isStored === undefined ? {} : { isStored }),
      }),
    );
    return { files: files.map((file) => file.relPath), held };
  };
  expect(await walk()).toEqual({
    files: ['other.md'],
    held: [
      ['i.md', 'name-clash', 'document', 1, dotless],
      [dotless, 'name-clash', 'document', 1, 'i.md'],
    ],
  });
  expect(await walk((relPath) => relPath === 'i.md')).toEqual({
    files: ['i.md', 'other.md'],
    held: [[dotless, 'name-clash', 'document', 1, 'i.md']],
  });
  expect(await walk(() => true)).toEqual({
    files: ['i.md', 'other.md', dotless],
    held: [],
  });
});

test('admits a folder and document with the same basename as distinct disk paths', async () => {
  await mkdir(join(folder, 'note'));
  await writeFile(join(folder, 'note.md'), 'one');
  await writeFile(join(folder, 'note/child.md'), 'two');
  expect((await inventory()).map((entry) => entry.relPath).sort()).toEqual([
    'note.md',
    'note/child.md',
  ]);
});

test('leaves a Markdown file that is not UTF-8 out instead of replacing its bytes', async () => {
  await writeFile(join(folder, 'note.md'), Buffer.from([0xff, 0xfe]));
  await writeFile(join(folder, 'other.md'), 'other');
  expect((await inventory()).map((entry) => entry.relPath)).toEqual(['other.md']);
  expect(await readFile(join(folder, 'note.md'))).toEqual(Buffer.from([0xff, 0xfe]));
});

test('hard-linked documents are each held with their shared file identity while the rest is inventoried', async () => {
  await writeFile(join(folder, 'note.md'), 'one');
  await link(join(folder, 'note.md'), join(folder, 'other.md'));
  await writeFile(join(folder, 'zeta.md'), 'two');
  const held: unknown[] = [];
  const files = await Array.fromAsync(
    inventoryImportedDocs(await identifyRoot(folder), filter, {
      onHeldName: (relPath, hazard, { kind, fileIdentities }) =>
        held.push([relPath, hazard, kind, fileIdentities]),
    }),
  );
  expect(files.map((file) => file.relPath)).toEqual(['zeta.md']);
  expect(held).toHaveLength(2);
  expect(held[0]).toEqual(['note.md', 'hard-link', 'document', [expect.any(String)]]);
  expect(held[1]).toEqual(['other.md', 'hard-link', 'document', (held[0] as unknown[])[3]]);
});

test('symlinked documents of every class are reported as links, never held, and every regular document is still yielded', async () => {
  await writeFile(join(folder, 'note.md'), 'one');
  await writeFile(join(folder, 'zeta.md'), 'two');
  await symlink('note.md', join(folder, 'alias.md'));
  await symlink(join(folder, 'missing.md'), join(folder, 'dangling.md'));
  await symlink('note.md', join(folder, 'asset.png'));
  await symlink('note.md', join(folder, 'notes.txt'));
  await symlink('note.md', join(folder, 'flow.mmd'));
  const held: unknown[] = [];
  const links: string[] = [];
  const files = await Array.fromAsync(
    inventoryImportedDocs(await identifyRoot(folder), filter, {
      onHeldName: (...hold) => held.push(hold),
      onLink: (relPath) => links.push(relPath),
    }),
  );
  expect(files.map((entry) => entry.relPath)).toEqual(['note.md', 'zeta.md']);
  expect(held).toEqual([]);
  expect(links).toEqual(['alias.md', 'asset.png', 'dangling.md', 'flow.mmd', 'notes.txt']);
});

test('a directory-only exception does not re-include an ignored symlink to a folder', async () => {
  await writeFile(join(folder, '.gitignore'), 'notes\n!notes/\n');
  await mkdir(join(folder, 'source'));
  await symlink('source', join(folder, 'notes'), 'dir');
  await symlink('source', join(folder, 'visible'), 'dir');
  const live = createContentFilter({
    projectDir: folder,
    contentDir: folder,
    includeAssets: false,
    includeGitExcludes: false,
    liveIgnoreFiles: true,
  });
  const links: string[] = [];
  await Array.fromAsync(
    inventoryImportedDocs(await identifyRoot(folder), live.createDiscoverySnapshot(), {
      onLink: (path) => links.push(path),
    }),
  );
  expect(links).toEqual(['visible']);
});

test('a symlink is reported as a link without being followed, whatever it points at and whether or not a folder is stored there, while excluded links are not', async () => {
  await mkdir(join(folder, 'real'));
  await writeFile(join(folder, 'real', 'page.md'), 'one');
  await symlink('real', join(folder, 'linked'));
  await symlink('real', join(folder, 'stored'));
  await symlink('real', join(folder, 'paged.md'));
  await symlink('real', join(folder, 'ignored'));
  await symlink('real/page.md', join(folder, 'data'));
  await symlink(join(folder, 'missing'), join(folder, 'dangling'));
  await symlink('loop', join(folder, 'loop'));
  const held: unknown[] = [];
  const links: string[] = [];
  const files = await Array.fromAsync(
    inventoryImportedDocs(await identifyRoot(folder), filter, {
      isStored: (relPath, kind) => kind === 'folder' && relPath === 'stored',
      onHeldName: (...hold) => held.push(hold),
      onLink: (relPath) => links.push(relPath),
    }),
  );
  expect(files.map((entry) => entry.relPath)).toEqual(['real/page.md']);
  expect(held).toEqual([]);
  expect(links).toEqual(['dangling', 'data', 'linked', 'loop', 'paged.md', 'stored']);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a link whose target cannot be inspected is reported as a link, stored folder or not, and never held',
  async () => {
    await mkdir(join(folder, 'locked', 'inner'), { recursive: true });
    await writeFile(join(folder, 'data.bin'), 'data');
    await symlink(join(folder, 'missing'), join(folder, 'gone'));
    await symlink('looped', join(folder, 'looped'));
    await symlink('data.bin', join(folder, 'filed'));
    await symlink('locked/inner', join(folder, 'shut'));
    await symlink('locked/inner', join(folder, 'fresh'));
    await chmod(join(folder, 'locked'), 0o000);
    try {
      const held: unknown[] = [];
      const others: string[] = [];
      const links: string[] = [];
      await Array.fromAsync(
        inventoryImportedDocs(
          await identifyRoot(folder),
          { ...filter, isDirExcluded: (relPath: string) => relPath === 'locked' },
          {
            isStored: (relPath, kind) =>
              kind === 'folder' && ['filed', 'gone', 'looped', 'shut'].includes(relPath),
            onHeldName: (...hold) => held.push(hold),
            onOtherFile: (relPath) => others.push(relPath),
            onLink: (relPath) => links.push(relPath),
          },
        ),
      );
      expect(held).toEqual([]);
      expect(others).toEqual(['data.bin']);
      expect(links).toEqual(['filed', 'fresh', 'gone', 'looped', 'shut']);
    } finally {
      await chmod(join(folder, 'locked'), 0o755);
    }
  },
);
test.skipIf(process.platform === 'win32')(
  'a document replaced by a symlink after the directory listing reads as a changed inventory, not a raw ELOOP',
  async () => {
    await writeFile(join(folder, 'a.md'), 'a');
    await writeFile(join(folder, 'target.md'), 'target');
    const walk = inventoryImportedDocs(await identifyRoot(folder), {
      ...filter,
      isExcluded: (relPath: string) => {
        if (relPath === 'a.md') {
          rmSync(join(folder, 'a.md'));
          symlinkSync('target.md', join(folder, 'a.md'));
        }
        return filter.isExcluded(relPath);
      },
    });
    await expect(walk.next()).rejects.toBeInstanceOf(InventoryChangedError);
  },
);

test('a check of the root finds it missing once it is moved away, and replaced by a folder or a file made at its path', async () => {
  const root = await identifyRoot(folder);
  const moved = `${folder}-moved`;
  await rename(folder, moved);
  try {
    const gone = (reason: BrainFolderGone['reason']) =>
      expect.objectContaining({ name: 'BrainFolderGoneError', folder: root.path, reason });
    await expect(assertRootIdentity(root)).rejects.toEqual(gone('missing'));
    await mkdir(folder);
    await expect(assertRootIdentity(root)).rejects.toEqual(gone('replaced'));
    await rm(folder, { recursive: true });
    await writeFile(folder, 'a file where the folder was');
    await expect(assertRootIdentity(root)).rejects.toEqual(gone('replaced'));
    await rm(folder);
    await rename(moved, folder);
    await expect(assertRootIdentity(root)).resolves.toBeUndefined();
  } finally {
    await rm(moved, { recursive: true, force: true });
  }
});

const STARTED_ON: RootIdentity = {
  path: '/brains/notes',
  device: '64769',
  inode: '153120',
  birth: '1792613526487274405',
};

const readsRealCreationTimes = () => true;

const neverAsked = () => {
  throw new Error('asked whether this process still reads real creation times');
};

test.each([
  ['another device number', { ...STARTED_ON, device: '64770' }],
  ['another file id', { ...STARTED_ON, inode: '153121' }],
  ['the same file id and another creation time', { ...STARTED_ON, birth: '1792613599000000000' }],
  ['the same ids reached by another real path', { ...STARTED_ON, path: '/brains/moved/notes' }],
])(
  'while this process reads real creation times, a folder at the path with %s is not the folder the server started on',
  (_, current) => {
    expect(sameRootFolder(STARTED_ON, { ...STARTED_ON }, readsRealCreationTimes)).toBe(true);
    expect(sameRootFolder(STARTED_ON, current, readsRealCreationTimes)).toBe(false);
  },
);

test('a start where no creation time was known decides by device number and file id', () => {
  const { birth: _unknownAtStart, ...started } = STARTED_ON;
  expect(sameRootFolder(started, { ...started, birth: '1792613599000000000' }, neverAsked)).toBe(
    true,
  );
  expect(sameRootFolder(started, { ...started, inode: '153121' }, neverAsked)).toBe(false);
  expect(sameRootFolder(started, { ...started, device: '64770' }, neverAsked)).toBe(false);
});

test('the check asks whether this process still reads real creation times only when the creation time alone differs', () => {
  expect(sameRootFolder(STARTED_ON, { ...STARTED_ON }, neverAsked)).toBe(true);
  expect(
    sameRootFolder(
      STARTED_ON,
      { ...STARTED_ON, inode: '153121', birth: '1792613599000000000' },
      neverAsked,
    ),
  ).toBe(false);
});

test('once this process no longer reads real creation times, a folder whose creation time alone differs is the folder the server started on, recognized by device number and file id from then on', () => {
  const started: RootIdentity = { ...STARTED_ON };
  expect(sameRootFolder(started, { ...started, birth: '1792613599000000000' }, () => false)).toBe(
    true,
  );
  expect(sameRootFolder(started, { ...started, birth: '1792613612000000000' }, neverAsked)).toBe(
    true,
  );
  expect(sameRootFolder(started, { ...started, inode: '153121' }, neverAsked)).toBe(false);
  expect(sameRootFolder(started, { ...started, path: '/brains/moved/notes' }, neverAsked)).toBe(
    false,
  );
});

test('a document removed after the directory listing reads as a changed inventory, not a raw ENOENT', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await writeFile(join(folder, 'b.md'), 'b');
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    isStored: (relPath) => {
      if (relPath === 'b.md') rmSync(join(folder, 'b.md'), { force: true });
      return false;
    },
  });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  await expect(walk.next()).rejects.toThrow(
    new InventoryChangedError('Document removed during inventory: b.md'),
  );
});

test('a folder replaced by a file after its own listing reads as a changed inventory when its document is read, not a raw ENOTDIR', async () => {
  await mkdir(join(folder, 'outer'));
  await writeFile(join(folder, 'outer', 'a.md'), 'a');
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    isStored: (relPath) => {
      if (relPath === 'outer/a.md') {
        rmSync(join(folder, 'outer'), { recursive: true, force: true });
        writeFileSync(join(folder, 'outer'), 'now a file');
      }
      return false;
    },
  });
  await expect(walk.next()).rejects.toThrow(
    new InventoryChangedError('Document removed during inventory: outer/a.md'),
  );
});

const READ_AHEAD_TEST_MS = 20_000;
const READ_AHEAD_GUARD_MS = READ_AHEAD_TEST_MS - 5_000;

test('later documents are read while an earlier one is still being read, and every report and document arrives in folder order', {
  timeout: READ_AHEAD_TEST_MS,
}, async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await writeFile(join(folder, 'aux.md'), 'device name');
  await link(join(folder, 'a.md'), join(folder, 'b.md'));
  await writeFile(join(folder, 'c.md'), 'c');
  const laterRead = Promise.withResolvers<void>();
  const guard = setTimeout(
    () => laterRead.reject(new Error('b.md was not read while a.md was still being read')),
    READ_AHEAD_GUARD_MS,
  );
  onTestFinished(() => clearTimeout(guard));
  const events: string[] = [];
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    holdAlias: async (relPath) => {
      if (relPath === 'b.md') laterRead.resolve();
      else await laterRead.promise;
      return false;
    },
    onHeldName: (relPath, hazard, _entry) => {
      events.push(`${hazard} ${relPath}`);
    },
    nameRules: 'windows',
  });
  for await (const file of walk) events.push(`yield ${file.relPath}`);
  expect(events).toEqual(['hard-link a.md', 'device-name aux.md', 'hard-link b.md', 'yield c.md']);
});

test.skipIf(process.platform === 'win32')(
  'a walk that refuses an entry yields every document before it first',
  async () => {
    await writeFile(join(folder, 'a.md'), 'a');
    execFileSync('mkfifo', [join(folder, 'b.md')]);
    const walk = inventoryImportedDocs(await identifyRoot(folder), filter);
    expect((await walk.next()).value?.relPath).toBe('a.md');
    await expect(walk.next()).rejects.toThrow('Import refuses a non-regular document: b.md');
  },
);

test('a document the caller has taken is not kept alive while the walk reads the rest of its folder', async () => {
  for (const name of ['a.md', 'b.md', 'c.md']) await writeFile(join(folder, name), name);
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter);
  const first = await takenBytes(walk);
  expect((await walk.next()).value?.relPath).toBe('b.md');
  await setImmediate();
  collectGarbage();
  collectGarbage();
  expect(first.deref()).toBeUndefined();
  await walk.return(undefined);
});

async function takenBytes(walk: AsyncGenerator<ImportedFile>): Promise<WeakRef<Uint8Array>> {
  const { value } = await walk.next();
  if (!value) throw new Error('the walk yielded no document');
  return new WeakRef(value.bytes);
}

test('a report with nothing queued ahead of it reaches the caller before the walk decides on the next entry', async () => {
  await writeFile(join(folder, 'x.bin'), 'x');
  await writeFile(join(folder, 'y.bin'), 'y');
  const events: string[] = [];
  const walk = inventoryImportedDocs(
    await identifyRoot(folder),
    {
      isExcluded: (path) => {
        events.push(`decide ${path}`);
        return false;
      },
      isDirExcluded: () => false,
    },
    { onOtherFile: (relPath) => events.push(`other ${relPath}`) },
  );
  expect(await Array.fromAsync(walk)).toEqual([]);
  expect(events).toEqual(['decide x.bin', 'other x.bin', 'decide y.bin', 'other y.bin']);
});

test('reports queued behind a document read wait for it before the walk decides on a hundred more entries', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  const others = Array.from(
    { length: 200 },
    (_, index) => `f-${String(index).padStart(3, '0')}.bin`,
  );
  for (const name of others) await writeFile(join(folder, name), name);
  const events: string[] = [];
  const walk = inventoryImportedDocs(
    await identifyRoot(folder),
    {
      isExcluded: (path) => {
        events.push(`decide ${path}`);
        return false;
      },
      isDirExcluded: () => false,
    },
    { onOtherFile: (relPath) => events.push(`other ${relPath}`) },
  );
  for await (const file of walk) events.push(`yield ${file.relPath}`);
  expect(events.filter((event) => event.startsWith('yield '))).toEqual(['yield a.md']);
  expect(events.indexOf('yield a.md')).toBeLessThan(events.indexOf('decide f-100.bin'));
  expect(events.filter((event) => event.startsWith('other '))).toEqual(
    others.map((name) => `other ${name}`),
  );
  expect(events.indexOf('yield a.md')).toBeLessThan(events.indexOf('other f-000.bin'));
});

test('a folder is reported and entered only after every document listed before it has arrived', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'b'));
  await writeFile(join(folder, 'b', 'c.md'), 'c');
  const events: string[] = [];
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    onDirectory: (relPath) => events.push(`enter ${relPath}`),
  });
  for await (const file of walk) events.push(`yield ${file.relPath}`);
  expect(events).toEqual(['yield a.md', 'enter b', 'yield b/c.md']);
});

async function walkWithSlowLaterRead(options: { removeBeforeRead?: string } = {}): Promise<{
  walk: AsyncGenerator<ImportedFile>;
  laterRead: { started: boolean; finished: boolean };
}> {
  await writeFile(join(folder, 'a.md'), 'a');
  await writeFile(join(folder, 'b.md'), 'b');
  await writeFile(join(folder, 'c.md'), 'c');
  await link(join(folder, 'c.md'), join(folder, 'c.bin'));
  const laterRead = { started: false, finished: false };
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    isStored: (relPath) => {
      if (relPath === options.removeBeforeRead) rmSync(join(folder, relPath), { force: true });
      return false;
    },
    holdAlias: async () => {
      laterRead.started = true;
      await sleep(50);
      laterRead.finished = true;
      return true;
    },
  });
  return { walk, laterRead };
}

test('a walk that fails partway finishes the reads it started ahead before it rejects', async () => {
  const { walk, laterRead } = await walkWithSlowLaterRead({ removeBeforeRead: 'b.md' });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  await expect(walk.next()).rejects.toBeInstanceOf(InventoryChangedError);
  expect(laterRead).toEqual({ started: true, finished: true });
});

test('a walk its caller stops early finishes the reads it started ahead before it returns', async () => {
  const { walk, laterRead } = await walkWithSlowLaterRead();
  for await (const file of walk) {
    expect(file.relPath).toBe('a.md');
    break;
  }
  expect(laterRead).toEqual({ started: true, finished: true });
});

test('a folder removed after its parent listing reads as a changed inventory, not a raw ENOENT', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'outer', 'inner'), { recursive: true });
  await writeFile(join(folder, 'outer', 'inner', 'n.md'), 'n');
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    onDirectory: (path) => {
      if (path === 'outer') rmSync(join(folder, 'outer'), { recursive: true });
    },
  });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  await expect(walk.next()).rejects.toThrow(
    new InventoryChangedError('Folder removed during inventory: outer'),
  );
});

test('a folder replaced by a file after its parent listing reads as a changed inventory', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'outer'));
  await writeFile(join(folder, 'outer', 'n.md'), 'n');
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    onDirectory: (path) => {
      if (path !== 'outer') return;
      rmSync(join(folder, 'outer'), { recursive: true });
      writeFileSync(join(folder, 'outer'), 'now a file');
    },
  });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  await expect(walk.next()).rejects.toThrow(
    new InventoryChangedError('Folder replaced during inventory: outer'),
  );
});

test('a folder whose parent became a file mid-walk reads as a changed inventory, not a raw ENOTDIR', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'outer', 'inner'), { recursive: true });
  await writeFile(join(folder, 'outer', 'inner', 'n.md'), 'n');
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    onDirectory: (path) => {
      if (path !== 'outer/inner') return;
      rmSync(join(folder, 'outer'), { recursive: true });
      writeFileSync(join(folder, 'outer'), 'now a file');
    },
  });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  await expect(walk.next()).rejects.toThrow(
    new InventoryChangedError('Folder removed during inventory: outer/inner'),
  );
});

test('a folder removed while the progress count walks the folder reads as a changed inventory, not a raw ENOENT', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'outer', 'inner'), { recursive: true });
  await writeFile(join(folder, 'outer', 'inner', 'n.md'), 'n');
  const counting = countImportedDocs(await identifyRoot(folder), {
    isExcluded: filter.isExcluded,
    isDirExcluded: (path) => {
      if (path === 'outer') rmSync(join(folder, 'outer'), { recursive: true });
      return filter.isDirExcluded(path);
    },
  });
  await expect(counting).rejects.toBeInstanceOf(InventoryChangedError);
  await expect(counting).rejects.toThrow('Folder removed during inventory: outer');
});

test('a folder replaced by a symlink mid-walk still fails as a changed identity', async () => {
  await writeFile(join(folder, 'a.md'), 'a');
  await mkdir(join(folder, 'outer'));
  await mkdir(join(folder, 'elsewhere'));
  const walk = inventoryImportedDocs(await identifyRoot(folder), filter, {
    onDirectory: (path) => {
      if (path !== 'outer') return;
      rmSync(join(folder, 'outer'), { recursive: true });
      symlinkSync(join(folder, 'elsewhere'), join(folder, 'outer'));
    },
  });
  expect((await walk.next()).value?.relPath).toBe('a.md');
  const failure = walk.next();
  await expect(failure).rejects.toThrow('Import directory identity changed');
  await expect(failure).rejects.not.toBeInstanceOf(InventoryChangedError);
});

test('the progress count admits what staging admits, ownership included', async () => {
  await mkdir(join(folder, 'ignored'));
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'query.sql'), 'select 1;\n');
  await writeFile(join(folder, 'binary.sql'), Buffer.from([0xff, 0xfe, 0x00]));
  await writeFile(join(folder, 'empty.txt'), '');
  await writeFile(join(folder, 'ignored/other.md'), '# Other\n');
  await writeFile(join(folder, 'logo.svg'), '<svg/>\n');
  await writeFile(join(folder, 'real.csv.md'), 'shadowing\n');
  await writeFile(join(folder, 'real.csv'), 'a,b\n');
  const root = await identifyRoot(folder);
  expect(await countImportedDocs(root, filter)).toBe(4);
  expect(await countImportedDocs(root, filter, new Set(['empty.txt', 'binary.sql']))).toBe(6);
});

test('a nested shadow sibling excluded by a path-anchored rule shadows nothing in the walk or the count', async () => {
  await mkdir(join(folder, 'sub'));
  await writeFile(join(folder, 'sub/real.csv'), 'a,b\n');
  await writeFile(join(folder, 'sub/real.csv.md'), 'shadowing\n');
  const anchored = {
    isExcluded: (relPath: string) => relPath === 'sub/real.csv.md' || filter.isExcluded(relPath),
    isDirExcluded: filter.isDirExcluded,
  };
  const root = await identifyRoot(folder);
  const walked = await Array.fromAsync(inventoryImportedDocs(root, anchored));
  expect(walked.map(({ relPath }) => relPath)).toEqual(['sub/real.csv']);
  expect(await countImportedDocs(root, anchored)).toBe(1);
});

test('a birth time a pass observes replaces the recorded one', () => {
  expect(
    recordedBirth(
      { fileIdentity: '1:7', fileBirth: '20' },
      { fileIdentity: '1:7', fileBirth: '10' },
    ),
  ).toBe('20');
  expect(
    recordedBirth(
      { fileIdentity: '1:8', fileBirth: '20' },
      { fileIdentity: '1:7', fileBirth: '10' },
    ),
  ).toBe('20');
});

test('a pass that cannot tell the birth time keeps the recorded one only for the same file', () => {
  expect(
    recordedBirth(
      { fileIdentity: '1:7', fileBirth: null },
      { fileIdentity: '1:7', fileBirth: '10' },
    ),
  ).toBe('10');
  expect(
    recordedBirth(
      { fileIdentity: '1:8', fileBirth: null },
      { fileIdentity: '1:7', fileBirth: '10' },
    ),
  ).toBeNull();
  expect(recordedBirth({ fileIdentity: '1:7', fileBirth: null }, undefined)).toBeNull();
});

test('a landed file still at its path keeps its identity and birth time', async () => {
  const path = join(folder, 'note.md');
  await writeFile(path, 'published\n');
  await changeAfterBirth(path);
  const landed = lstatSync(path, { bigint: true });
  expect(await landedFileIdentity(path, `${landed.dev}:${landed.ino}`)).toEqual({
    fileIdentity: `${landed.dev}:${landed.ino}`,
    fileBirth: String(landed.birthtimeNs),
  });
});

test.each(['removed', 'replaced', 'moved with its folder'] as const)(
  'a landed file %s before it settles leaves its page with no file identity',
  async (change) => {
    const path = join(folder, 'docs/note.md');
    await mkdir(join(folder, 'docs'));
    await writeFile(path, 'published\n');
    await changeAfterBirth(path);
    const landed = lstatSync(path, { bigint: true });
    if (change === 'removed') await rm(path);
    if (change === 'replaced') {
      await writeFile(`${path}.save`, 'saved over\n');
      await rename(`${path}.save`, path);
    }
    if (change === 'moved with its folder')
      await rename(join(folder, 'docs'), join(folder, 'moved'));
    expect(await landedFileIdentity(path, `${landed.dev}:${landed.ino}`)).toEqual({
      fileIdentity: null,
      fileBirth: null,
    });
  },
);

test('a publication that landed no file has no identity to record', async () => {
  expect(await landedFileIdentity(join(folder, 'note.md'), null)).toEqual({
    fileIdentity: null,
    fileBirth: null,
  });
});

test('same-stem siblings two folders deep all appear in the walk and the count', async () => {
  await mkdir(join(folder, 'docs/guides'), { recursive: true });
  await writeFile(join(folder, 'docs/guides/note.md'), 'one');
  await writeFile(join(folder, 'docs/guides/note.mdx'), 'two');
  await writeFile(join(folder, 'docs/guides/real.csv'), 'a,b\n');
  await writeFile(join(folder, 'docs/guides/real.csv.md'), 'shadowing\n');
  await writeFile(join(folder, 'docs/note.md'), 'three');
  const root = await identifyRoot(folder);
  const walked = (await inventory()).map(({ relPath }) => relPath).sort((a, b) => (a < b ? -1 : 1));
  expect(walked).toEqual([
    'docs/guides/note.md',
    'docs/guides/note.mdx',
    'docs/guides/real.csv',
    'docs/guides/real.csv.md',
    'docs/note.md',
  ]);
  expect(await countImportedDocs(root, filter)).toBe(5);
});

test('macOS AppleDouble sidecars beside pages stay out of the walk and the count under the live content filter', async () => {
  const appleDouble = Buffer.concat([
    Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]),
    Buffer.from('Mac OS X        '),
  ]);
  await mkdir(join(folder, 'notes'));
  await writeFile(join(folder, 'notes/iota.md'), '# Iota\n');
  await writeFile(join(folder, 'notes/iota-copy.md'), '# Iota\n');
  await writeFile(join(folder, 'notes/._iota.md'), appleDouble);
  await writeFile(join(folder, 'notes/._iota-copy.md'), appleDouble);
  await writeFile(join(folder, '._top.md'), appleDouble);
  await writeFile(join(folder, 'notes/.hidden.md'), '# Hidden\n');
  const live = createContentFilter({
    projectDir: folder,
    contentDir: folder,
    includeAssets: false,
    textOnlyDocuments: true,
  });
  const root = await identifyRoot(folder);
  const walked = (await Array.fromAsync(inventoryImportedDocs(root, live)))
    .map(({ relPath }) => relPath)
    .sort();
  expect(walked).toEqual(['notes/.hidden.md', 'notes/iota-copy.md', 'notes/iota.md']);
  expect(await countImportedDocs(root, live)).toBe(3);
});

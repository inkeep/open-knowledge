import { describe, expect, test } from 'vitest';
import { dirEntry, fileEntry, unreadableFileEntry } from './external-drop-entries.test-helper.ts';
import {
  captureExternalDrop,
  collectDroppedFiles,
  MAX_FILES_PER_DROP,
  refuseDrop,
} from './external-drop-entries.ts';

function folderItem(entry: FileSystemDirectoryEntry) {
  return {
    kind: 'file',
    webkitGetAsEntry: () => entry,
    getAsFile: () => new File([], entry.name),
  };
}

function fileItem(file: File) {
  return { kind: 'file', webkitGetAsEntry: () => fileEntry(file), getAsFile: () => file };
}

function stringItem() {
  return { kind: 'string', webkitGetAsEntry: () => null, getAsFile: () => null };
}

function dataTransferWithItems(items: readonly object[]): DataTransfer {
  return { items, files: [] } as unknown as DataTransfer;
}

function text(name: string): File {
  return new File(['x'], name);
}

async function collect(dataTransfer: DataTransfer, maxFiles = MAX_FILES_PER_DROP) {
  const collected = await collectDroppedFiles(captureExternalDrop(dataTransfer), { maxFiles });
  if (collected.kind !== 'read') return collected;
  return {
    files: collected.files.map(({ file, folders }) => ({ name: file.name, folders })),
    unreadableFiles: collected.unreadableFiles,
    unreadableFolders: collected.unreadableFolders,
  };
}

describe('external folder drop', () => {
  test('a nested folder yields each file with the folder chain from the dropped root', async () => {
    const photos = dirEntry('Photos', [
      fileEntry(text('cover.png')),
      dirEntry('2024', [fileEntry(text('a.png')), dirEntry('raw', [fileEntry(text('a.cr3'))])]),
    ]);

    expect(await collect(dataTransferWithItems([folderItem(photos)]))).toEqual({
      files: [
        { name: 'cover.png', folders: ['Photos'] },
        { name: 'a.png', folders: ['Photos', '2024'] },
        { name: 'a.cr3', folders: ['Photos', '2024', 'raw'] },
      ],
      unreadableFiles: [],
      unreadableFolders: [],
    });
  });

  test('a folder served in batches of 60, 40 and then empty yields all 100 files', async () => {
    const notes = Array.from({ length: 100 }, (_, index) => fileEntry(text(`note-${index}.md`)));
    const folder = dirEntry('Notes', notes, { batchSize: 60 });

    const collected = await collect(dataTransferWithItems([folderItem(folder)]));

    if (!('files' in collected)) expect.unreachable('100 files are within the drop limit');
    expect(collected.files).toHaveLength(100);
    expect(collected.files[0]).toEqual({ name: 'note-0.md', folders: ['Notes'] });
    expect(collected.files[59]).toEqual({ name: 'note-59.md', folders: ['Notes'] });
    expect(collected.files[60]).toEqual({ name: 'note-60.md', folders: ['Notes'] });
    expect(collected.files[99]).toEqual({ name: 'note-99.md', folders: ['Notes'] });
    expect(collected.unreadableFiles).toEqual([]);
  });

  test('a loose file and a folder dropped together both arrive, string items ignored', async () => {
    const drafts = dirEntry('Drafts', [fileEntry(text('plan.md'))]);

    expect(
      await collect(
        dataTransferWithItems([fileItem(text('readme.md')), stringItem(), folderItem(drafts)]),
      ),
    ).toEqual({
      files: [
        { name: 'readme.md', folders: [] },
        { name: 'plan.md', folders: ['Drafts'] },
      ],
      unreadableFiles: [],
      unreadableFolders: [],
    });
  });

  test('dot-named files and folders inside a dropped folder are skipped', async () => {
    const project = dirEntry('Project', [
      fileEntry(text('.DS_Store')),
      dirEntry('.git', [fileEntry(text('HEAD'))]),
      fileEntry(text('index.md')),
      dirEntry('docs', [fileEntry(text('.hidden.md')), fileEntry(text('guide.md'))]),
    ]);

    expect(await collect(dataTransferWithItems([folderItem(project)]))).toEqual({
      files: [
        { name: 'index.md', folders: ['Project'] },
        { name: 'guide.md', folders: ['Project', 'docs'] },
      ],
      unreadableFiles: [],
      unreadableFolders: [],
    });
  });

  test('a file that cannot be read is reported by path while its siblings still arrive', async () => {
    const photos = dirEntry('Photos', [
      dirEntry('2024', [
        fileEntry(text('before.png')),
        unreadableFileEntry('a.png'),
        fileEntry(text('after.png')),
      ]),
    ]);

    expect(await collect(dataTransferWithItems([folderItem(photos)]))).toEqual({
      files: [
        { name: 'before.png', folders: ['Photos', '2024'] },
        { name: 'after.png', folders: ['Photos', '2024'] },
      ],
      unreadableFiles: ['Photos/2024/a.png'],
      unreadableFolders: [],
    });
  });

  test('a folder whose listing fails is reported as a folder, not a file, while the rest of the walk continues', async () => {
    const photos = dirEntry('Photos', [
      dirEntry('locked', [fileEntry(text('secret.png'))], { readError: true }),
      fileEntry(text('open.png')),
    ]);

    expect(await collect(dataTransferWithItems([folderItem(photos)]))).toEqual({
      files: [{ name: 'open.png', folders: ['Photos'] }],
      unreadableFiles: [],
      unreadableFolders: ['Photos/locked'],
    });
  });

  test('a loose drop skips nameless empty files', async () => {
    const dataTransfer = dataTransferWithItems([
      fileItem(text('a.md')),
      fileItem(new File([], '')),
      fileItem(text('b.md')),
    ]);

    expect(await collect(dataTransfer)).toEqual({
      files: [
        { name: 'a.md', folders: [] },
        { name: 'b.md', folders: [] },
      ],
      unreadableFiles: [],
      unreadableFolders: [],
    });
  });
});

describe('refusing a drop of more than 100 files from its listing', () => {
  test('100 files in a folder are read and 101 are refused', async () => {
    const notes = (count: number) =>
      Array.from({ length: count }, (_, index) => fileEntry(text(`note-${index}.md`)));

    const hundred = await collect(
      dataTransferWithItems([folderItem(dirEntry('Notes', notes(100)))]),
    );
    const hundredAndOne = await collect(
      dataTransferWithItems([folderItem(dirEntry('Notes', notes(101)))]),
    );

    if (!('files' in hundred)) expect.unreachable('100 files are within the drop limit');
    expect(hundred.files).toHaveLength(100);
    expect(hundredAndOne).toEqual({ kind: 'too-many-files' });
  });

  test('an uncapped walk reads every file of a 250-file folder and a loose file, which the 100-file cap refuses', async () => {
    const shelf = (name: string, count: number) =>
      dirEntry(
        name,
        Array.from({ length: count }, (_, index) => fileEntry(text(`${name}-${index}.md`))),
      );
    const drop = () =>
      dataTransferWithItems([
        folderItem(dirEntry('Archive', [shelf('2023', 150), shelf('2024', 100)])),
        fileItem(text('readme.md')),
      ]);

    const uncapped = await collect(drop(), Number.POSITIVE_INFINITY);
    const capped = await collect(drop());

    if (!('files' in uncapped)) expect.unreachable('an uncapped walk never refuses');
    expect(uncapped.files).toHaveLength(251);
    expect(uncapped.files[0]).toEqual({ name: '2023-0.md', folders: ['Archive', '2023'] });
    expect(uncapped.files[149]).toEqual({ name: '2023-149.md', folders: ['Archive', '2023'] });
    expect(uncapped.files[249]).toEqual({ name: '2024-99.md', folders: ['Archive', '2024'] });
    expect(uncapped.files[250]).toEqual({ name: 'readme.md', folders: [] });
    expect(uncapped.unreadableFiles).toEqual([]);
    expect(capped).toEqual({ kind: 'too-many-files' });
  });

  test('101 files are refused even when one of them cannot be read', async () => {
    const notes = [
      ...Array.from({ length: 100 }, (_, index) => fileEntry(text(`note-${index}.md`))),
      unreadableFileEntry('gone.md'),
    ];

    expect(await collect(dataTransferWithItems([folderItem(dirEntry('Notes', notes))]))).toEqual({
      kind: 'too-many-files',
    });
  });

  test('files spread across subfolders and loose files count together toward the limit', async () => {
    const shelf = (name: string, count: number) =>
      dirEntry(
        name,
        Array.from({ length: count }, (_, index) => fileEntry(text(`${name}-${index}.md`))),
      );
    const archive = dirEntry('Archive', [shelf('2023', 50), shelf('2024', 50)]);

    expect(
      await collect(dataTransferWithItems([fileItem(text('readme.md')), folderItem(archive)])),
    ).toEqual({ kind: 'too-many-files' });
  });

  test('a loose file dropped after a full folder brings the drop over the limit', async () => {
    const notes = dirEntry(
      'Notes',
      Array.from({ length: 100 }, (_, index) => fileEntry(text(`note-${index}.md`))),
    );

    expect(
      await collect(dataTransferWithItems([folderItem(notes), fileItem(text('readme.md'))])),
    ).toEqual({ kind: 'too-many-files' });
  });

  test('a folder of 10,000 files is refused without reading any file or listing the whole folder', async () => {
    let fileReads = 0;
    let listingReads = 0;
    const notes = Array.from({ length: 10_000 }, (_, index) =>
      fileEntry(text(`note-${index}.md`), {
        onRead: () => {
          fileReads += 1;
        },
      }),
    );
    const folder = dirEntry('Library', notes, {
      batchSize: 100,
      onRead: () => {
        listingReads += 1;
      },
    });

    expect(await collect(dataTransferWithItems([folderItem(folder)]))).toEqual({
      kind: 'too-many-files',
    });
    expect(fileReads).toBe(0);
    expect(listingReads).toBeLessThan(100);
  });
});

const MIB = 1024 * 1024;
const PER_FILE_LIMIT = 100 * MIB;

function sized(name: string, size: number) {
  const file = new File([], name);
  Object.defineProperty(file, 'size', { value: size });
  return { file, folders: ['Drop'] };
}

function smallFiles(count: number) {
  return Array.from({ length: count }, (_, index) => sized(`note-${index}.md`, 1));
}

describe('refusing a drop before anything uploads', () => {
  test('100 small files are accepted', () => {
    expect(refuseDrop(smallFiles(100), PER_FILE_LIMIT)).toBeNull();
  });

  test('exactly 500 MiB in total is accepted and one byte more is refused with the total', () => {
    const atLimit = Array.from({ length: 5 }, (_, index) => sized(`${index}.mov`, 100 * MIB));
    const overLimit = [...atLimit, sized('extra.txt', 1)];

    expect(refuseDrop(atLimit, PER_FILE_LIMIT)).toBeNull();
    expect(refuseDrop(overLimit, PER_FILE_LIMIT)).toEqual({
      kind: 'too-large-in-total',
      totalBytes: 500 * MIB + 1,
    });
  });

  test('a file at the per-file limit is accepted and one byte over is refused by its path in the drop', () => {
    expect(refuseDrop([sized('at.mov', PER_FILE_LIMIT)], PER_FILE_LIMIT)).toBeNull();
    expect(
      refuseDrop([sized('ok.md', 1), sized('big.mov', PER_FILE_LIMIT + 1)], PER_FILE_LIMIT),
    ).toEqual({ kind: 'file-too-large', path: 'Drop/big.mov', maxFileBytes: PER_FILE_LIMIT });
  });

  test('an over-limit file is named by its path in the drop even when the drop is also over the total', () => {
    const drop = [sized('huge.mov', 600 * MIB)];

    expect(refuseDrop(drop, PER_FILE_LIMIT)).toEqual({
      kind: 'file-too-large',
      path: 'Drop/huge.mov',
      maxFileBytes: PER_FILE_LIMIT,
    });
  });
});

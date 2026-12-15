import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type CloudConvertWaitingCause,
  carriedHoldDetail,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  diskChanges,
  diskEntries,
  type ExportedMove,
  editedOfflineText,
  exportMove,
  type GitMarker,
  ONLY_THE_CONVERSION_MARKER,
  type SeededMove,
  scratchDir,
  seedFileDocuments,
  seedMove,
  startGitOperation,
  type WaitingCause,
  waitingPagesBrain,
} from './move-waiting-pages.test-helper.ts';

const PAGES = 3;
const MODE_BITS_BIND = process.platform !== 'win32' && process.getuid?.() !== 0;
const BACKSLASH_IS_A_NAME = process.platform !== 'win32';
const CLOUD = { projectUrl: 'https://cloud.example/brains/moved', cloudProjectId: 'moved' };
const CASE_MS = 180_000;

interface MovedAndSeeded {
  readonly moved: ExportedMove;
  readonly seeded: SeededMove;
}

async function moveAndSeed(cause: WaitingCause): Promise<MovedAndSeeded> {
  const brain = await waitingPagesBrain(cause, PAGES);
  onTestFinished(() => brain.close());
  const out = await scratchDir('ok-move-class-out-');
  onTestFinished(() => out.remove());
  const state = await scratchDir('ok-move-class-state-');
  onTestFinished(() => state.remove());
  const moved = await exportMove(brain, out.path, CLOUD);
  expect(diskChanges(moved.diskBefore, moved.diskAfterExport)).toEqual(ONLY_THE_CONVERSION_MARKER);
  const seeded = await seedMove(moved, state.path);
  expect(diskChanges(moved.diskBefore, await diskEntries(brain.folder))).toEqual(
    ONLY_THE_CONVERSION_MARKER,
  );
  return { moved, seeded };
}

const pagePaths = (moved: ExportedMove) => moved.brain.pages.map((page) => page.relPath);

function replicaText(base64: string): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, Buffer.from(base64, 'base64'));
    return doc.getText('source').toString();
  } finally {
    doc.destroy();
  }
}

async function seededPages(moved: ExportedMove) {
  const paths = new Set(pagePaths(moved));
  return (await seedFileDocuments(moved.exported.seedFile))
    .filter((seed) => paths.has(seed.relPath))
    .map((seed) => ({
      relPath: seed.relPath,
      base: new TextDecoder().decode(Buffer.from(seed.baseBytes, 'base64')),
      moved: replicaText(seed.replicaUpdate),
      ...(seed.hold === undefined ? {} : { hold: seed.hold }),
    }));
}

const heldSeeds = (moved: ExportedMove, hold: CloudConvertWaitingCause) =>
  moved.brain.pages.map((page) => ({
    relPath: page.relPath,
    base: page.brainText,
    moved: page.brainText,
    hold,
  }));

const unheldSeeds = (moved: ExportedMove) =>
  moved.brain.pages.map((page) => ({
    relPath: page.relPath,
    base: page.brainText,
    moved: page.brainText,
  }));

const carriedHolds = (
  moved: ExportedMove,
  cause: CloudConvertWaitingCause,
  shape: 'both-modified' | 'delete-modify',
) =>
  moved.brain.pages.map((page) => ({
    relPath: page.relPath,
    reason: 'conflict',
    owner: 'user',
    shape,
    detail: carriedHoldDetail(cause),
    conflictRows: 1,
  }));

const strandedFiles = (moved: ExportedMove) =>
  moved.brain.pages.flatMap((page) => (page.stranded === null ? [] : [page.stranded]));

describe('a move hands each held page to folder sync by what is at its path, through the real local brain, convert host and seed, and changes no file in the folder', () => {
  test.for(
    (
      [
        { arrange: 'changed-file', cause: 'file-changed' },
        { arrange: 'outside-file-at-new-page', cause: 'outside-file' },
        { arrange: 'grown-past-page-limit', cause: 'file-changed' },
        { arrange: 'hard-link', cause: 'hard-link' },
        { arrange: 'read-only-folder', cause: 'file-unavailable' },
        { arrange: 'interrupted-write', cause: 'write-interrupted' },
        { arrange: 'unrecognized-record', cause: 'unrecognized' },
      ] as const satisfies readonly { arrange: WaitingCause; cause: CloudConvertWaitingCause }[]
    ).filter(({ arrange }) => arrange !== 'read-only-folder' || MODE_BITS_BIND),
  )(
    'a regular file at the page path: $arrange is held as $cause against the page text, the file left as it is',
    async ({ arrange, cause }) => {
      const { moved, seeded } = await moveAndSeed(arrange);
      expect(moved.exported.waiting).toEqual([{ cause, paths: pagePaths(moved) }]);
      expect(moved.exported.attachments).toEqual([]);
      expect(moved.brain.pages.every((page) => page.diskText !== null)).toBe(true);
      expect(await seededPages(moved)).toEqual(heldSeeds(moved, cause));
      expect(seeded.result.held).toEqual(pagePaths(moved));
      expect(seeded.result.notConnected).toEqual([]);
      expect(seeded.result.stranded).toEqual([]);
      expect(seeded.holds).toEqual(carriedHolds(moved, cause, 'both-modified'));
    },
    CASE_MS,
  );

  test(
    'a page renamed in the app whose rename is held by an outside file at its new name: the outside file is held against the page text, and the file left at the old name is kept off folder sync as stranded and listed',
    async () => {
      const { moved, seeded } = await moveAndSeed('renamed-in-app');
      const stranded = strandedFiles(moved);
      expect(stranded.map((file) => file.relPath)).toEqual([
        'renamed/before-001.md',
        'renamed/before-002.md',
        'renamed/before-003.md',
      ]);
      expect(moved.exported.waiting).toEqual([{ cause: 'outside-file', paths: pagePaths(moved) }]);
      expect(await seededPages(moved)).toEqual(heldSeeds(moved, 'outside-file'));
      expect(seeded.result.held).toEqual(pagePaths(moved));
      expect(seeded.result.stranded).toEqual([
        { cause: 'left-at-old-name', paths: stranded.map((file) => file.relPath) },
      ]);
      expect(seeded.holds.map(({ relPath, detail }) => [relPath, detail])).toEqual(
        [
          ...pagePaths(moved).map(
            (relPath) => [relPath, carriedHoldDetail('outside-file')] as const,
          ),
          ...stranded.map((file) => [file.relPath, carriedHoldDetail('left-at-old-name')] as const),
        ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      for (const file of stranded)
        expect(await readFile(join(moved.brain.folder, file.relPath), 'utf8')).toBe(file.text);
    },
    CASE_MS,
  );

  test(
    'nothing at the page path after its file was deleted on disk: the page is held as a disk change not applied, shaped as deleted here and kept in Cloud',
    async () => {
      const { moved, seeded } = await moveAndSeed('deleted-file');
      expect(moved.exported.waiting).toEqual([
        { cause: 'disk-change-not-applied', paths: pagePaths(moved) },
      ]);
      expect(moved.brain.pages.every((page) => page.diskText === null)).toBe(true);
      expect(await seededPages(moved)).toEqual(heldSeeds(moved, 'disk-change-not-applied'));
      expect(seeded.result.held).toEqual(pagePaths(moved));
      expect(seeded.holds).toEqual(carriedHolds(moved, 'disk-change-not-applied', 'delete-modify'));
    },
    CASE_MS,
  );

  test(
    'nothing at the page path under another cause: the page moves with no hold and no seed, for folder sync to write its file by its own rules, and is not left on the list of files that still need attention',
    async () => {
      const { moved, seeded } = await moveAndSeed('interrupted-write-deleted');
      expect(moved.inventory.waiting).toEqual([
        { cause: 'write-interrupted', paths: pagePaths(moved) },
      ]);
      expect(moved.exported.waiting).toEqual([]);
      expect(moved.brain.pages.every((page) => page.diskText === null)).toBe(true);
      expect(await seededPages(moved)).toEqual([]);
      expect(seeded.result.held).toEqual([]);
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );

  test(
    'bytes that are not UTF-8 at the page path: the page is seeded against its text with no hold, for folder sync to refuse the file on each pass',
    async () => {
      const { moved, seeded } = await moveAndSeed('not-utf8');
      expect(moved.exported.waiting).toEqual([{ cause: 'not-utf8', paths: pagePaths(moved) }]);
      expect(moved.exported.attachments).toEqual([]);
      expect(await seededPages(moved)).toEqual(unheldSeeds(moved));
      expect(seeded.result).toMatchObject({ held: [], notConnected: [] });
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );
});

describe('a move leaves every page without a hold to sync as it always has, through the real local brain, convert host and seed', () => {
  test(
    'an edit saved to a page file while the app was closed is taken in and moves as the page newest text, seeded with no hold',
    async () => {
      const { moved, seeded } = await moveAndSeed('edited-offline');
      expect(moved.inventory.waiting).toEqual([]);
      expect(moved.exported.waiting).toEqual([]);
      expect(await seededPages(moved)).toEqual(
        moved.brain.pages.map((page, index) => ({
          relPath: page.relPath,
          base: editedOfflineText(index),
          moved: editedOfflineText(index),
        })),
      );
      expect(seeded.result).toMatchObject({ held: [], notConnected: [] });
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );

  test(
    'a page whose own file matches its text gets no hold beside an outside file whose name clashes with it, and the outside file is what waits',
    async () => {
      const { moved, seeded } = await moveAndSeed('name-clash-outside');
      const outside = ['kept/PAGE-001.mdx', 'kept/PAGE-002.mdx', 'kept/PAGE-003.mdx'];
      expect(moved.inventory.blockers).toEqual([]);
      expect(moved.inventory.waiting).toEqual([{ cause: 'refused-name', paths: outside }]);
      expect(moved.exported.waiting).toEqual([{ cause: 'refused-name', paths: outside }]);
      expect(await seededPages(moved)).toEqual(unheldSeeds(moved));
      expect(seeded.result).toMatchObject({ held: [], notConnected: [] });
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );

  test.for([
    { arrange: 'symlink-at-path', cause: 'symlink', stillWaiting: true },
    { arrange: 'folder-at-path', cause: 'not-a-file', stillWaiting: false },
  ] as const)(
    'something other than a regular file at the page path: $arrange is listed in the review as $cause, and the move takes the change in as the local brain always has, leaving the page out and listing a link it refuses',
    async ({ arrange, cause, stillWaiting }) => {
      const { moved, seeded } = await moveAndSeed(arrange);
      expect(moved.inventory.waiting).toEqual([{ cause, paths: pagePaths(moved) }]);
      expect(moved.exported.waiting).toEqual(
        stillWaiting ? [{ cause, paths: pagePaths(moved) }] : [],
      );
      expect(moved.exported.seedDocuments).toBe(0);
      expect(seeded.result.held).toEqual([]);
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );

  test.for(
    (
      [
        {
          arrange: 'unportable-name-beside',
          waiting: [{ cause: 'unportable-name', paths: ['kept/back\\slash.md'] }],
        },
      ] as const
    ).filter(({ arrange }) => arrange !== 'unportable-name-beside' || BACKSLASH_IS_A_NAME),
  )(
    'a cause that names no page: $arrange lists only a file it names, while every page is seeded as usual and nothing is held',
    async ({ arrange, waiting }) => {
      const { moved, seeded } = await moveAndSeed(arrange);
      expect(moved.exported.waiting).toEqual(waiting);
      expect(await seededPages(moved)).toEqual(unheldSeeds(moved));
      expect(seeded.result.held).toEqual([]);
      expect(seeded.holds).toEqual([]);
    },
    CASE_MS,
  );
});

describe('a move refuses while Git is busy in the folder, through the real local brain and convert host, and changes no file in the folder but the conversion marker', () => {
  test.for([
    { marker: 'MERGE_HEAD', refusal: 'FolderSyncPausedError' },
    { marker: 'index.lock', refusal: 'LocalFilesUnsettledError' },
  ] as const satisfies readonly { marker: GitMarker; refusal: string }[])(
    'held pages with $marker in .git, a lock still there past the short wait: the export refuses, and nothing in the folder changes but the conversion marker the move had already written',
    async ({ marker, refusal }) => {
      const brain = await waitingPagesBrain('changed-file', PAGES);
      onTestFinished(() => brain.close());
      await startGitOperation(brain.sandbox, marker);
      const out = await scratchDir('ok-move-class-out-');
      onTestFinished(() => out.remove());
      const before = await diskEntries(brain.folder);
      await expect(exportMove(brain, out.path, CLOUD)).rejects.toMatchObject({
        name: refusal,
        message: expect.stringContaining(marker),
      });
      expect(diskChanges(before, await diskEntries(brain.folder))).toEqual(
        ONLY_THE_CONVERSION_MARKER,
      );
    },
    CASE_MS,
  );
});

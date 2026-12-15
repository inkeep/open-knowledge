import { renameSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { changeFolderOnDisk, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

interface MoveCase {
  name: string;
  from: string;
  to: string;
  files: Record<string, string>;
  before: string;
  after: string;
  movedPaths: string[];
  movedPage?: { path: string; expected: string };
}

const moves: MoveCase[] = [
  {
    name: 'renaming an image',
    from: 'pic.png',
    to: 'pic2.png',
    files: { 'pic.png': 'image bytes' },
    before: '<img src="pic.png" />\n\n![picture](pic.png)\n',
    after: '<img src="pic2.png" />\n\n![picture](pic2.png)\n',
    movedPaths: ['pic.png'],
  },
  {
    name: 'moving an image',
    from: 'a/pic.png',
    to: 'b/pic.png',
    files: { 'a/pic.png': 'image bytes' },
    before: '<img src="a/pic.png" />\n',
    after: '<img src="b/pic.png" />\n',
    movedPaths: ['a/pic.png'],
  },
  {
    name: 'renaming a page',
    from: 'page.md',
    to: 'next.md',
    files: { 'page.md': '# Page\n' },
    before: '[page](page.md)\n',
    after: '[page](next.md)\n',
    movedPaths: ['page.md'],
  },
  {
    name: 'renaming a mixed folder',
    from: 'old',
    to: 'new',
    files: { 'old/page.md': '![inside](pic.png)\n', 'old/pic.png': 'image bytes' },
    before: '[page](old/page.md)\n\n<img src="old/pic.png" />\n',
    after: '[page](new/page.md)\n\n<img src="new/pic.png" />\n',
    movedPaths: ['old/page.md', 'old/pic.png'],
    movedPage: { path: 'new/page.md', expected: '![inside](pic.png)\n' },
  },
  {
    name: 'moving a page away from its image',
    from: 'a/page.md',
    to: 'b/page.md',
    files: { 'a/page.md': '<img src="pic.png" />\n', 'a/pic.png': 'image bytes' },
    before: '[page](a/page.md)\n',
    after: '[page](b/page.md)\n',
    movedPaths: ['a/page.md'],
    movedPage: { path: 'b/page.md', expected: '<img src="../a/pic.png" />\n' },
  },
  {
    name: 'renaming an image-only folder',
    from: 'old',
    to: 'new',
    files: { 'old/pic.png': 'image bytes' },
    before: '<img src="old/pic.png" />\n',
    after: '<img src="new/pic.png" />\n',
    movedPaths: ['old/pic.png'],
  },
];

function targetId(host: LocalFolderHost, path: string) {
  const registry = host.localBrain.storage.docRegistry;
  return path.endsWith('.md')
    ? registry.idForPath(storedDocumentPath(path))
    : registry.resolveAssetPath(path)?.assetId;
}

for (const mode of ['while running', 'while stopped']) {
  for (const move of moves) {
    test(`${move.name} ${mode} preserves saved references`, async ({ onTestFinished }) => {
      const sandbox = await makeFolderHostSandbox({ ...move.files, 'ref.md': move.before });
      onTestFinished(() => sandbox.close());
      await mkdir(dirname(join(sandbox.folder, move.to)), { recursive: true });
      let host = await sandbox.start();
      await host.opening;
      expect(await host.settleProjection(10_000)).toBe(true);
      const originalIds = move.movedPaths.map((path) => targetId(host, path));
      expect(originalIds.every(Boolean)).toBe(true);

      if (mode === 'while stopped') await host.close();
      await changeFolderOnDisk(() =>
        renameSync(join(sandbox.folder, move.from), join(sandbox.folder, move.to)),
      );
      if (mode === 'while stopped') {
        host = await sandbox.start();
        await host.opening;
      }

      const destinations = move.movedPaths.map((path) => move.to + path.slice(move.from.length));
      await expect
        .poll(() => destinations.every((path) => targetId(host, path)), { timeout: 10_000 })
        .toBe(true);
      expect(await host.settleProjection(10_000)).toBe(true);
      expect.soft(await readFile(join(sandbox.folder, 'ref.md'), 'utf8')).toBe(move.after);
      if (move.movedPage) {
        expect
          .soft(await readFile(join(sandbox.folder, move.movedPage.path), 'utf8'))
          .toBe(move.movedPage.expected);
      }
      expect(destinations.map((path) => targetId(host, path))).toEqual(originalIds);
    });
  }
}

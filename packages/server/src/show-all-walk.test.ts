import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import { afterAll, expect, test } from 'vitest';
import { createTempDirFactory } from '../../../test-support/temp-dir.test-helper.ts';
import { createContentFilter } from './content-filter.ts';
import { walkContentDirForShowAll } from './show-all-walk.ts';

const makeTempDir = createTempDirFactory(afterAll);

test('the files listing gives each file the kind its name previews as, drawing BMP, ICO and APNG files as images', async () => {
  const dir = realpathSync(makeTempDir('ok-showall-media-kind-'));
  for (const name of [
    'icon.bmp',
    'favicon.ico',
    'anim.apng',
    'photo.png',
    'scan.tiff',
    'diagram.mmd',
    'blob.dat',
  ]) {
    writeFileSync(join(dir, name), 'bytes');
  }
  symlinkSync(join(dir, 'icon.bmp'), join(dir, 'linked.bmp'));
  const documents: DocumentListEntry[] = [];

  await walkContentDirForShowAll({
    contentDir: dir,
    contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
    dirFilter: null,
    maxEntries: 50_000,
    documents,
  });

  expect(
    Object.fromEntries(
      documents.flatMap((entry) => (entry.kind === 'asset' ? [[entry.path, entry.mediaKind]] : [])),
    ),
  ).toEqual({
    'icon.bmp': 'image',
    'linked.bmp': 'image',
    'favicon.ico': 'image',
    'anim.apng': 'image',
    'photo.png': 'image',
    'scan.tiff': null,
    'diagram.mmd': 'mermaid',
    'blob.dat': null,
  });
});

test('the files listing gives each document the path of its file on disk', async () => {
  const dir = realpathSync(makeTempDir('ok-showall-document-path-'));
  mkdirSync(join(dir, 'pair'));
  writeFileSync(join(dir, 'pair', 'foo.md'), '# md\n');
  writeFileSync(join(dir, 'pair', 'foo.mdx'), '# mdx\n');
  writeFileSync(join(dir, 'solo.md'), '# solo\n');
  symlinkSync(join(dir, 'solo.md'), join(dir, 'alias.md'));
  const documents: DocumentListEntry[] = [];

  await walkContentDirForShowAll({
    contentDir: dir,
    contentFilter: createContentFilter({ projectDir: dir, contentDir: dir }),
    dirFilter: null,
    maxEntries: 50_000,
    documents,
  });

  expect(
    documents
      .flatMap((entry) => (entry.kind === 'document' ? [[entry.documentPath, entry.path]] : []))
      .sort(),
  ).toEqual([
    ['alias.md', 'alias.md'],
    ['pair/foo.md', 'pair/foo.md'],
    ['pair/foo.mdx', 'pair/foo.mdx'],
    ['solo.md', 'solo.md'],
  ]);
});

import { sharedExtensions } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { getSchema } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { assetPathsReferencedBy } from './asset-link-paths';
import {
  __resetPageListCacheForTests,
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  setPageListCache,
} from './page-list-cache';

const DOC_NAME = 'notes/readme';
const schema = getSchema(sharedExtensions);

function cloudParsedEmbeds() {
  const parsed = new MarkdownManager({ extensions: sharedExtensions }).parse(
    '![[pic.png]]\n\n![[spec.pdf]]\n',
    { sourcePath: DOC_NAME },
  );
  const doc = schema.nodeFromJSON(parsed);
  return { image: doc.child(0), file: doc.child(1) };
}

function listAssets(...assetPaths: string[]): void {
  setPageListCache({
    pages: new Set([DOC_NAME]),
    folderPaths: new Set(['notes', 'assets']),
    assetPaths: new Set(assetPaths),
    pagesBySlug: buildPagesBySlugIndex([DOC_NAME], toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex([DOC_NAME], toWikiLinkSlug),
  });
}

afterEach(() => {
  __resetPageListCacheForTests();
});

describe('assetPathsReferencedBy on bare wiki embeds a cloud brain stores unresolved', () => {
  test('an embedded file reports the listed asset it shows', () => {
    listAssets('assets/pic.png', 'assets/spec.pdf');
    const { file } = cloudParsedEmbeds();
    expect(assetPathsReferencedBy(file, DOC_NAME)).toContain('assets/spec.pdf');
  });

  test('an embedded image reports the listed asset it shows', () => {
    listAssets('assets/pic.png', 'assets/spec.pdf');
    const { image } = cloudParsedEmbeds();
    expect(assetPathsReferencedBy(image, DOC_NAME)).toContain('assets/pic.png');
  });

  test('embeds whose assets are not listed keep the bare and page-relative names', () => {
    listAssets();
    const { file } = cloudParsedEmbeds();
    expect(new Set(assetPathsReferencedBy(file, DOC_NAME))).toEqual(
      new Set(['spec.pdf', 'notes/spec.pdf']),
    );
  });
});

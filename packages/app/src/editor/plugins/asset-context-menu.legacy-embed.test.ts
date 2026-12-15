import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { classifyContextMenuTarget } from './asset-context-menu';

const schema = getSchema(sharedExtensions);

function legacyEmbed(target: string, resolvedSrc: string | null = null) {
  return schema.nodeFromJSON({ type: 'wikiLinkEmbed', attrs: { target, resolvedSrc } });
}

describe('classifyContextMenuTarget on a legacy wiki embed node', () => {
  test('an uploaded embed resolves to its stored brain path, not to its document-relative target', () => {
    expect(
      classifyContextMenuTarget(
        legacyEmbed('scan one.pdf', '/assets/scan one.pdf'),
        'notes/readme',
      ),
    ).toEqual({ kind: 'asset', relPath: 'assets/scan one.pdf', title: 'scan one.pdf' });
  });

  test('an unresolved embed resolves its target literally, relative to the document', () => {
    expect(classifyContextMenuTarget(legacyEmbed('100%20done.pdf'), 'notes/readme')).toEqual({
      kind: 'asset',
      relPath: 'notes/100%20done.pdf',
      title: '100%20done.pdf',
    });
  });

  test('an embed whose target has an image extension is an image', () => {
    expect(classifyContextMenuTarget(legacyEmbed('photo.png'), 'notes/readme')).toEqual({
      kind: 'image',
      relPath: 'notes/photo.png',
      title: 'photo.png',
    });
  });
});

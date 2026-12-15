import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { createDocumentCorpusReadService } from './document-corpus-read-service.ts';
import type { StoredHeadEntry } from './providers.ts';

const PAGES: Record<string, string> = {
  'hero.md': '![logo](IMG/logo.png)\n',
  'gallery.md': '![a](img/a.png) ![b](img/b.png)\n',
  'credits.md': 'Images by the img team.\n',
  'plain.md': '# Nothing to link\n',
};

describe('bounded corpus reads over a provider without its own bounded readers', () => {
  function corpusOver(pages: Record<string, string>, duringRead?: () => void) {
    const heads: StoredHeadEntry[] = Object.entries(pages).map(([name, content]) => ({
      name: storedDocumentPath(name),
      content,
      changeKey: `stored-${name}`,
    }));
    return createDocumentCorpusReadService({
      collaborationPersistence: {
        readStoredHeads: async () => {
          duringRead?.();
          return heads;
        },
      },
    });
  }

  test('a mention read whose signal aborts while the pages are read rejects with the abort reason', async () => {
    const deadline = new AbortController();
    const corpus = corpusOver(PAGES, () => deadline.abort());

    await expect(
      corpus.readStoredHeadsMentioning(['img'], { limit: 3, signal: deadline.signal }),
    ).rejects.toBe(deadline.signal.reason);
  });

  test('only pages whose text contains the needle, in any case, are returned', async () => {
    const corpus = corpusOver(PAGES);

    const result = await corpus.readStoredHeadsMentioning(['Img'], { limit: 3 });

    if (result.truncated) throw new Error('a read at the limit was truncated');
    expect(result.heads.map((head) => head.name).sort()).toEqual([
      'credits.md',
      'gallery.md',
      'hero.md',
    ]);
    expect(result.heads.find((head) => head.name === 'hero.md')?.content).toBe(PAGES['hero.md']);
  });

  test('more matching pages than the limit read as truncated', async () => {
    const corpus = corpusOver(PAGES);

    expect(await corpus.readStoredHeadsMentioning(['img'], { limit: 2 })).toEqual({
      truncated: true,
    });
  });

  test('exactly the limit of matching pages are all returned', async () => {
    const corpus = corpusOver(PAGES);

    const result = await corpus.readStoredHeadsMentioning(['img'], { limit: 3 });

    if (result.truncated) throw new Error('read at the limit was truncated');
    expect(result.heads.map((head) => head.name).sort()).toEqual([
      'credits.md',
      'gallery.md',
      'hero.md',
    ]);
  });

  test('pages mentioning any needle count once toward one limit across every needle', async () => {
    const corpus = corpusOver(PAGES);

    for (const needle of ['logo.png', 'nothing']) {
      const alone = await corpus.readStoredHeadsMentioning([needle], { limit: 1 });
      expect(alone.truncated).toBe(false);
    }
    expect(await corpus.readStoredHeadsMentioning(['logo.png', 'nothing'], { limit: 1 })).toEqual({
      truncated: true,
    });

    const overlapping = await corpus.readStoredHeadsMentioning(['img', 'a.png'], { limit: 3 });
    if (overlapping.truncated) throw new Error('overlapping needles were truncated');
    expect(overlapping.heads.map((head) => head.name).sort()).toEqual([
      'credits.md',
      'gallery.md',
      'hero.md',
    ]);
  });

  test('no needles mention no page', async () => {
    const corpus = corpusOver(PAGES);

    expect(await corpus.readStoredHeadsMentioning([], { limit: 0 })).toEqual({
      truncated: false,
      heads: [],
    });
  });

  test('a capped read of more pages than the cap reads as truncated', async () => {
    const corpus = corpusOver(PAGES);

    expect(await corpus.readStoredHeadsCapped({ limit: 3 })).toEqual({ truncated: true });
  });

  test('a capped read of exactly the cap returns every page', async () => {
    const corpus = corpusOver(PAGES);

    const result = await corpus.readStoredHeadsCapped({ limit: 4 });

    if (result.truncated) throw new Error('read at the cap was truncated');
    expect(result.heads.map((head) => head.name).sort()).toEqual([
      'credits.md',
      'gallery.md',
      'hero.md',
      'plain.md',
    ]);
  });
});

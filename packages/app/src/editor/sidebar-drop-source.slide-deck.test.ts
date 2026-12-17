import { slideImageReferences } from '@inkeep/openknowledge-core/slides-preview';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { describe, expect, test } from 'vitest';
import { sidebarDropSourceText } from './sidebar-drop-source';

const DECK = 'talks/launch.md';

function deckImageFiles(markdown: string): (string | null)[] {
  return slideImageReferences(markdown).map((image) =>
    resolveAssetBrainPath(image.href, DECK, { literal: false }),
  );
}

describe('sidebarDropSourceText into a slide deck', () => {
  test('an image becomes a Markdown image named after the file', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'images/chart.png' }, DECK, { slideDeck: true }),
    ).toBe('![chart](/images/chart.png)');
  });

  test.each([
    'images/chart.png',
    'decks/pics/photo one.jpg',
    'pics/chart (1).webp',
    'pics/a]b [c].gif',
    'Team Notes/über café.jpeg',
    'logo.svg',
    'pics/100% done.png',
    'pics/q#3?.png',
    'pics/say "hi" & bye.webp',
  ])('the deck reads the dropped image %s as that file', (path) => {
    const markdown = sidebarDropSourceText({ kind: 'file', path }, DECK, { slideDeck: true });

    expect(deckImageFiles(markdown)).toEqual([path]);
  });

  test('a page or an attachment dropped into a deck keeps its link form', () => {
    expect(
      sidebarDropSourceText({ kind: 'page', documentPath: 'guides/setup.md' }, DECK, {
        slideDeck: true,
      }),
    ).toBe('[[guides/setup]]');
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'docs/spec.pdf' }, DECK, { slideDeck: true }),
    ).toBe('![[docs/spec.pdf]]');
  });

  test('a video or audio file dropped into a deck becomes a wiki embed like an attachment, since a deck admits no media element', () => {
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'assets/clip.mp4' }, DECK, { slideDeck: true }),
    ).toBe('![[assets/clip.mp4]]');
    expect(
      sidebarDropSourceText({ kind: 'file', path: 'assets/song.mp3' }, DECK, { slideDeck: true }),
    ).toBe('![[assets/song.mp3]]');
  });
});

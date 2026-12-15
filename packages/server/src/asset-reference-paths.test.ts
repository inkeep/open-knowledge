import { describe, expect, test } from 'vitest';
import {
  extractLocalAssetHrefs,
  isRemoteOrOpaqueHref,
  stripHrefDecorations,
} from './asset-reference-paths.ts';

describe('asset reference extraction', () => {
  test('extracts markdown image, markdown link, wiki link, and HTML link hrefs', () => {
    expect(
      extractLocalAssetHrefs(
        [
          '![Alt](./a.png)',
          '[Photo](./b.jpg)',
          '[PDF](./paper.pdf)',
          '![Spaced](<./my photo.png>)',
          '![[wiki.png]]',
          '[[linked-wiki.jpg]]',
          '[[linked-wiki.pdf]]',
          '<a href="./download.csv">Download</a>',
          '<a href=./unquoted.pdf>Unquoted</a>',
          '<a href=“./smart.pdf”>Smart</a>',
          "<a href='./single-quoted.pdf'>Single</a>",
          '<a data-href="./ignored.pdf">Ignored</a>',
          '<img src="./c.jpeg" />',
          '<img data-src="./placeholder.png" src="./real.png" />',
          '<image src="./d.png" />',
        ].join('\n'),
      ),
    ).toEqual([
      './a.png',
      './b.jpg',
      './paper.pdf',
      './my photo.png',
      'wiki.png',
      'linked-wiki.jpg',
      'linked-wiki.pdf',
      './download.csv',
      './unquoted.pdf',
      './smart.pdf',
      './single-quoted.pdf',
      './c.jpeg',
      './real.png',
      './d.png',
    ]);
  });

  test('reads balanced inline destinations in images and linked badges', () => {
    expect(
      extractLocalAssetHrefs(
        '![Photo](./Albums%20(Blue)/Photo.png) [![Badge](./badge.png)](./Booklet%20(First)/Guide.pdf)',
      ),
    ).toEqual(['./Albums%20(Blue)/Photo.png', './Booklet%20(First)/Guide.pdf']);
  });

  test('reads links whose text holds several balanced bracket pairs', () => {
    expect(
      extractLocalAssetHrefs(
        [
          '[A [b] C [d] E](./Repeated.pdf)',
          '[A [b [c] d] E](./Nested.pdf)',
          '[[draft] Guide](./Leading.pdf)',
        ].join('\n'),
      ),
    ).toEqual(['./Repeated.pdf', './Nested.pdf', './Leading.pdf']);
  });

  test('reads a backslash-escaped opening bracket as literal text', () => {
    expect(
      extractLocalAssetHrefs(
        [
          String.raw`\[A [b [c] d] E](./Escaped-nested.pdf)`,
          String.raw`\[Plain](./Escaped.pdf)`,
          String.raw`\\[Even](./Even.pdf)`,
          String.raw`\\\[Odd](./Odd.pdf)`,
        ].join('\n'),
      ),
    ).toEqual(['./Even.pdf']);
  });

  test('ignores asset-looking references in fenced code, inline code, and comments', () => {
    expect(
      extractLocalAssetHrefs(
        [
          '![Real](./real.png)',
          '',
          '```md',
          '![Example](./code.png)',
          '![[code-wiki.jpg]]',
          '```',
          'Inline `![Code](./inline.png)` text',
          '<!-- ![Comment](./comment.png) -->',
          '<!--',
          '<img src="./comment-block.jpeg" />',
          '-->',
          '<img src="./real-html.jpeg" />',
        ].join('\n'),
      ),
    ).toEqual(['./real.png', './real-html.jpeg']);
  });

  test('classifies remote or opaque hrefs', () => {
    expect(isRemoteOrOpaqueHref('#section')).toBe(true);
    expect(isRemoteOrOpaqueHref('//cdn.example.com/photo.png')).toBe(true);
    expect(isRemoteOrOpaqueHref('https://example.com/photo.png')).toBe(true);
    expect(isRemoteOrOpaqueHref('data:image/png;base64,abc')).toBe(true);
    expect(isRemoteOrOpaqueHref('./local/photo.png')).toBe(false);
  });

  test('strips angle brackets, hashes, and queries from hrefs', () => {
    expect(stripHrefDecorations('<./local/photo.png?size=1#hero>')).toBe('./local/photo.png');
    expect(stripHrefDecorations('./local/photo.png#hero')).toBe('./local/photo.png');
    expect(stripHrefDecorations('./local/photo.png?size=1')).toBe('./local/photo.png');
  });
});

import { describe, expect, test } from 'vitest';
import { documentEmbeddedMedia } from './document-embedded-media.ts';

describe('shared document media', () => {
  test('resolves rendered images and videos relative to the document', () => {
    expect(
      [
        ...documentEmbeddedMedia(
          '![chart](../assets/chart.png)\n\n![[assets/demo.mp4]]\n\n<video src="../assets/movie.webm" />',
          'notes/shared',
          ['assets/demo.mp4', 'notes/assets/demo.mp4'],
        ).paths,
      ].sort(),
    ).toEqual(['assets/chart.png', 'assets/demo.mp4', 'assets/movie.webm']);
  });

  test('does not treat links, code, comments or remote media as embeds', () => {
    const source =
      '[chart](../assets/private.png)\n\n`![chart](../assets/code.png)`\n\n```md\n![chart](../assets/fence.png)\n```\n\n<!-- ![chart](../assets/comment.png) -->\n\n![remote](https://other.test/private.png)\n\n![escape](../../private.png)\n\n![visible](../assets/visible.png)';
    expect([
      ...documentEmbeddedMedia(source, 'notes/shared', ['private-document.md']).paths,
    ]).toEqual(['assets/visible.png']);
  });

  test('does not evaluate dynamic or spread JSX sources', () => {
    expect([
      ...documentEmbeddedMedia(
        '<img src={"../assets/" + "private.png"} />\n\n<video {...props} src="../assets/private.mp4" />',
        'notes/shared',
        ['assets/demo.mp4', 'notes/assets/demo.mp4'],
      ).paths,
    ]).toEqual([]);
  });
});

test('recognizes static inline embeds', () => {
  expect(
    [
      ...documentEmbeddedMedia(
        'Inline <img src="../img/a.png" /> here and ![[img/b.mp4]].',
        'notes/shared',
        ['img/b.mp4'],
      ).paths,
    ].sort(),
  ).toEqual(['img/a.png', 'img/b.mp4']);
});

test('every uploaded file embedded in the document is shared, whatever its type', () => {
  const source = [
    '![[docs/wiki.pdf]]',
    '<Pdf src="../docs/viewer.pdf" />',
    '<File src="../docs/row.pdf" name="Row" />',
    '![[audio/wiki.mp3]]',
    '<audio src="../audio/native.ogg" controls />',
    'Inline ![[docs/inline.pdf]] embed.',
    '![[files/archive.zip]]',
    '<File src="../files/sheet.xlsx" />',
    '![[files/notes.docx]]',
    '![pdf in image syntax](../files/image-syntax.pdf)',
    '![[img/wiki.svg]]',
    '<img src="../img/native.svg" />',
  ].join('\n\n');
  expect(
    [
      ...documentEmbeddedMedia(source, 'notes/shared', [
        'docs/wiki.pdf',
        'audio/wiki.mp3',
        'docs/inline.pdf',
        'files/archive.zip',
        'files/notes.docx',
        'img/wiki.svg',
      ]).paths,
    ].sort(),
  ).toEqual([
    'audio/native.ogg',
    'audio/wiki.mp3',
    'docs/inline.pdf',
    'docs/row.pdf',
    'docs/viewer.pdf',
    'docs/wiki.pdf',
    'files/archive.zip',
    'files/image-syntax.pdf',
    'files/notes.docx',
    'files/sheet.xlsx',
    'img/native.svg',
    'img/wiki.svg',
  ]);
});

test('links are not embeds, and an embed resolves to its path whatever its extension', () => {
  expect(
    [
      ...documentEmbeddedMedia(
        [
          '[linked](../files/linked.pdf)',
          '[[files/archive.zip]]',
          '![[folder/other.mdx]]',
          '![[files/page.html]]',
          '<File src="../files/run.exe" />',
          '<File src="../files/run.sh" />',
          '![blob](../files/blob.bin)',
        ].join('\n\n'),
        'notes/shared',
        ['folder/other.mdx', 'files/archive.zip', 'files/page.html'],
      ).paths,
    ].sort(),
  ).toEqual([
    'files/blob.bin',
    'files/page.html',
    'files/run.exe',
    'files/run.sh',
    'folder/other.mdx',
  ]);
});
test('malformed MDX cannot suppress valid media or grant from its fallback text', () => {
  expect([
    ...documentEmbeddedMedia(
      '![ok](../img/a.png)\n\n<Foo>![hidden](../img/b.png)</Bar>',
      'notes/shared',
      [],
    ).paths,
  ]).toEqual(['img/a.png']);
});

test('only literal video posters become media grants', () => {
  expect(
    [
      ...documentEmbeddedMedia(
        '<video src="../img/movie.mp4" poster="../img/poster.png" />\n\n<video poster={privatePath} />',
        'notes/shared',
        [],
      ).paths,
    ].sort(),
  ).toEqual(['img/movie.mp4', 'img/poster.png']);
});

test('SVG and MKV embeds are shared', () => {
  expect(
    [
      ...documentEmbeddedMedia(
        '![svg](../img/a.svg)\n\n<video src="../img/a.mkv" />',
        'notes/shared',
        [],
      ).paths,
    ].sort(),
  ).toEqual(['img/a.mkv', 'img/a.svg']);
});

test('editor-written embeds with a root-relative source are shared', () => {
  const result = documentEmbeddedMedia(
    [
      '<WikiEmbedFile src="/files/pv bundle.zip" target="files/pv bundle.zip" />',
      '<WikiEmbedFile src="/payload.bin" target="payload.bin" />',
      '<WikiEmbedVideo src="/clips/demo.mp4" target="clips/demo.mp4" />',
      '<Pdf src="/docs/brief.pdf" />',
      '<audio src="/audio/tone.wav" controls />',
      '<img src="/img/photo%20one.png" />',
      '<video src="/clips/a%20b.mp4" controls />',
      '![[files/live.zip]]',
    ].join('\n\n'),
    'notes/shared',
    ['files/pv bundle.zip', 'payload.bin', 'clips/demo.mp4', 'files/live.zip'],
  );
  expect([...result.paths].sort()).toEqual([
    'audio/tone.wav',
    'clips/a b.mp4',
    'clips/demo.mp4',
    'docs/brief.pdf',
    'files/live.zip',
    'files/pv bundle.zip',
    'img/photo one.png',
    'payload.bin',
  ]);
  expect(result.references.get('/files/pv bundle.zip')).toBe('files/pv bundle.zip');
  expect(result.references.get('/payload.bin')).toBe('payload.bin');
});

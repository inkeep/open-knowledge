import { expect, test } from 'vitest';
import { previewBrainMedia } from './preview-brain-media';
import { buildPreviewIframeHeader } from './preview-iframe-header';

const origin = 'http://localhost:4101';
const nested = 'fishing-log/trip.md';

test.each([
  ['note', 'assets/2026-06-20/clip.mp4', 'assets/2026-06-20/clip.mp4'],
  [nested, 'assets/2026-06-20/clip.mp4', 'fishing-log/assets/2026-06-20/clip.mp4'],
  [nested, './assets/clip.mp4', 'fishing-log/assets/clip.mp4'],
  [nested, '../assets/clip.mp4', 'assets/clip.mp4'],
  [nested, '/assets/clip.mp4', 'assets/clip.mp4'],
  [nested, 'a%20b.MP4#t=5', 'fishing-log/a%20b.MP4#t=5'],
])('resolves %s with %s like an editor embed', (doc, src, path) => {
  expect(previewBrainMedia(`<video src="${src}"></video>`, doc, origin)).toEqual({
    content: `<video src="${origin}/${path}"></video>`,
    localMediaOrigin: origin,
  });
});

test('rewrites only static attributes without reserializing the surrounding document', () => {
  const before = `<!doctype html><html lang='en'><style>/* <img src="style.png"> */</style>
    <script>const html = '<video src="script.mp4"></video>';</script>
    <!-- <audio src="comment.wav"> --><body onload="start()">`;
  const html =
    '<VIDEO poster="still.png"><source src=movie.webm></VIDEO><audio src="a.ogg"></audio><img src="b&amp;c.jpg">';
  expect(previewBrainMedia(before + html, 'page', origin).content).toBe(
    before +
      `<VIDEO poster="${origin}/still.png"><source src="${origin}/movie.webm"></VIDEO><audio src="${origin}/a.ogg"></audio><img src="${origin}/b%26c.jpg">`,
  );
});

test.each([
  '../../clip.mp4',
  '/../../clip.mp4',
  '%2e%2e/%2e%2e/clip.mp4',
  '..%2fclip.mp4',
  '..\\clip.mp4',
  'note.md',
  'x.html',
  'x.json',
  'x.yml',
  'x.txt',
  '.env',
  'x.md?file=.png',
  'https://example.org/a.png',
  'http://localhost:3000/clip.mp4',
  '//example.org/a.png',
  'data:image/png,a.png',
  'blob:https://example.org/a.png',
  'javascript:a.png',
  'file:///a.png',
  'ok-app://localhost/a.png',
  'ok-local-file:///a.png',
])('leaves %s alone without opening the local origin', (src) => {
  const content = `<img src="${src}">`;
  expect(previewBrainMedia(content, nested, origin)).toEqual({
    content,
    localMediaOrigin: undefined,
  });
});

test.each([origin, 'http://127.0.0.1:3001', 'http://[::1]:5182'])(
  'only image and media directives gain %s',
  (local) => {
    const header = buildPreviewIframeHeader('light', null, local);
    expect(header).toBe(
      buildPreviewIframeHeader('light', null)
        .replace('img-src https: data: blob:', `img-src https: data: blob: ${local}`)
        .replace('media-src https: data: blob:', `media-src https: data: blob: ${local}`),
    );
  },
);

test.each([
  undefined,
  'http:',
  '*',
  'http://localhost',
  'http://localhost:0',
  'http://localhost:65536',
  'http://localhost:3000/path',
  'http://localhost:3000; script-src *',
  'http://localhost.evil:3000',
  'http://127.0.0.2:3000',
  'https://app.openknowledge.com',
  'ok-app://localhost',
])('refuses a missing or unsafe local origin %s', (local) => {
  const content = '<video src="clip.mp4"></video>';
  expect(previewBrainMedia(content, nested, local)).toEqual({
    content,
    localMediaOrigin: undefined,
  });
  expect(buildPreviewIframeHeader('light', null, local)).toBe(
    buildPreviewIframeHeader('light', null),
  );
});

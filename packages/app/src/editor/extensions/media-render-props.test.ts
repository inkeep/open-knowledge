import { describe, expect, test } from 'vitest';
import {
  normalizeDocRelativeMediaRenderProps,
  resolveWikiEmbedRenderProps,
} from './media-render-props.ts';

describe('normalizeDocRelativeMediaRenderProps', () => {
  test('resolves ./ image src against a root document', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'img',
        { src: './pasted-20260520-165209.png' },
        'README',
      ),
    ).toEqual({ src: '/pasted-20260520-165209.png' });
  });

  test('resolves ./ image src against the current document directory', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'img',
        { src: './pasted-20260520-165209.png' },
        'notes/today',
      ),
    ).toEqual({ src: '/notes/pasted-20260520-165209.png' });
  });

  test('resolves ../ image src against the current document directory', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'img',
        { src: '../pasted-20260520-165209.png' },
        'notes/today',
      ),
    ).toEqual({ src: '/pasted-20260520-165209.png' });
  });

  test('leaves absolute and remote image src values unchanged', () => {
    const absolute = { src: '/pasted-20260520-165209.png' };
    const remote = { src: 'https://example.com/pasted.png' };

    expect(normalizeDocRelativeMediaRenderProps('img', absolute, 'notes/today')).toBe(absolute);
    expect(normalizeDocRelativeMediaRenderProps('img', remote, 'notes/today')).toBe(remote);
  });

  test('resolves every doc-relative srcset candidate the same way as src', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'img',
        { src: './cat.png', srcset: './cat.png 1x, ../shared/cat@2x.png 2x' },
        'notes/today',
      ),
    ).toEqual({ src: '/notes/cat.png', srcset: '/notes/cat.png 1x, /shared/cat@2x.png 2x' });
  });

  test('leaves an absolute and remote srcset unchanged', () => {
    const props = { src: '/cat.png', srcset: '/cat.png 1x, https://example.com/cat@2x.png 2x' };
    expect(normalizeDocRelativeMediaRenderProps('img', props, 'notes/today')).toBe(props);
  });

  test('does not guess without a source document', () => {
    const props = { src: './pasted-20260520-165209.png' };
    expect(normalizeDocRelativeMediaRenderProps('img', props, null)).toBe(props);
  });

  test('does not rewrite non-image component props', () => {
    const props = { src: './pasted-20260520-165209.png' };
    expect(normalizeDocRelativeMediaRenderProps('Callout', props, 'notes/today')).toBe(props);
  });

  test('resolves ./ image src for CommonMarkImage descriptor', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'CommonMarkImage',
        { src: './pasted-20260520-165209.png' },
        'notes/today',
      ),
    ).toEqual({ src: '/notes/pasted-20260520-165209.png' });
  });

  test('resolves a ./ video poster against the current document directory', () => {
    expect(
      normalizeDocRelativeMediaRenderProps(
        'video',
        { src: '/media/clip.mp4', poster: './thumb.png' },
        'notes/today',
      ),
    ).toEqual({ src: '/media/clip.mp4', poster: '/notes/thumb.png' });
  });

  test.each([
    [
      'a folder name with URL characters',
      './thumb.png',
      'Sprint#2 100%?/today',
      '/Sprint%232 100%25%3F/thumb.png',
    ],
    [
      'a query and a fragment',
      './thumb.png?v=a/../b#t=1',
      'notes/today',
      '/notes/thumb.png?v=a/../b#t=1',
    ],
    ['spaces around the attribute value', ' ./thumb.png\n', 'notes/today', '/notes/thumb.png'],
    ['spaces around an address from the brain root', ' /thumb.png', 'notes/today', '/thumb.png'],
    ['a path that leaves the brain', '../../thumb.png', 'notes/today', '../../thumb.png'],
  ])('resolves a video poster with %s from the page folder', (_case, poster, page, rendered) => {
    expect(
      normalizeDocRelativeMediaRenderProps('video', { src: '/media/clip.mp4', poster }, page)
        .poster,
    ).toBe(rendered);
  });

  test('resolves ./ media src for video and audio descriptors', () => {
    expect(
      normalizeDocRelativeMediaRenderProps('video', { src: './demo.mp4' }, 'notes/today'),
    ).toEqual({ src: '/notes/demo.mp4' });
    expect(
      normalizeDocRelativeMediaRenderProps('audio', { src: './song.mp3' }, 'notes/today'),
    ).toEqual({ src: '/notes/song.mp3' });
  });

  test('resolves relative PDF src against the current document directory', () => {
    expect(
      normalizeDocRelativeMediaRenderProps('Pdf', { src: './test.pdf' }, 'notes/today'),
    ).toEqual({
      src: '/notes/test.pdf',
    });
    expect(
      normalizeDocRelativeMediaRenderProps('Pdf', { src: '../test.pdf' }, 'notes/archive/today'),
    ).toEqual({ src: '/notes/test.pdf' });
  });

  test('resolves relative File src against the current document directory', () => {
    expect(
      normalizeDocRelativeMediaRenderProps('File', { src: './document.docx' }, 'notes/today'),
    ).toEqual({ src: '/notes/document.docx' });
    expect(
      normalizeDocRelativeMediaRenderProps(
        'File',
        { src: '../archive.zip' },
        'notes/archive/today',
      ),
    ).toEqual({ src: '/notes/archive.zip' });
  });
});

describe('JSX src-ref registry ↔ render-prop normalization parity', () => {
  test("every registry row's resolution matches the renderer's doc-relative set", async () => {
    const { JSX_SRC_REF_TAGS } = await import('@inkeep/openknowledge-core');
    const { DOC_RELATIVE_SRC_COMPONENTS } = await import('./media-render-props.ts');
    for (const spec of JSX_SRC_REF_TAGS) {
      const rendererResolvesDocRelative = DOC_RELATIVE_SRC_COMPONENTS.has(spec.tagName);
      expect
        .soft(
          spec.resolution === 'doc-relative',
          `${spec.tagName}: registry says '${spec.resolution}' but DOC_RELATIVE_SRC_COMPONENTS.has(...) is ${rendererResolvesDocRelative} — the graph/rewriter would resolve srcs differently than the renderer loads them`,
        )
        .toBe(rendererResolvesDocRelative);
    }
  });
});

describe('resolveWikiEmbedRenderProps file sizes from the listing', () => {
  const listing = {
    assetPaths: new Set(['assets/spec.pdf', 'assets/x.pdf']),
    assetSizes: new Map([
      ['assets/spec.pdf', 12345],
      ['assets/x.pdf', 4096],
    ]),
  };

  test('a bare file embed with no stored size shows the listed size', () => {
    const stored = { src: 'spec.pdf', target: 'spec.pdf' };
    expect(
      resolveWikiEmbedRenderProps(
        'WikiEmbedFile',
        { src: 'spec.pdf', name: undefined, size: undefined },
        stored,
        'notes/readme',
        listing,
      ),
    ).toEqual({ src: '/assets/spec.pdf', name: undefined, size: '12.1 KiB' });
  });

  test('a file embed keeps its stored size when the listing has a different length', () => {
    const stored = { src: 'spec.pdf', target: 'spec.pdf', size: '2 KB' };
    expect(
      resolveWikiEmbedRenderProps(
        'WikiEmbedFile',
        { src: 'spec.pdf', name: undefined, size: '2 KB' },
        stored,
        'notes/readme',
        listing,
      ),
    ).toEqual({ src: '/assets/spec.pdf', name: undefined, size: '2 KB' });
  });

  test('a state written into the document is ignored for a hand-written File and a wiki attachment', () => {
    const authored = { src: '/assets/x.pdf', targetState: 'missing' };
    expect(
      resolveWikiEmbedRenderProps('File', authored, authored, 'notes/readme', listing),
    ).not.toHaveProperty('targetState');
    const stored = { src: 'x.pdf', target: 'x.pdf', targetState: 'awaiting-listing' };
    expect(
      resolveWikiEmbedRenderProps(
        'WikiEmbedFile',
        { src: 'x.pdf', targetState: 'awaiting-listing' },
        stored,
        'notes/readme',
        listing,
      ),
    ).not.toHaveProperty('targetState');
  });

  test('a hand-written File with no size gets no size from the listing', () => {
    const props = { src: '/assets/x.pdf' };
    const rendered = resolveWikiEmbedRenderProps('File', props, props, 'notes/readme', listing);
    expect(rendered).toBe(props);
    expect(rendered.size).toBeUndefined();
  });
});

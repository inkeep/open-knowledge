import { afterEach, describe, expect, test } from 'vitest';
import { collectPageImages, pageFrom, viewerImageAttributes } from './page-images';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

afterEach(() => {
  document.body.replaceChildren();
});

function pageImage(alt: string): HTMLImageElement {
  const image = document.createElement('img');
  image.src = PIXEL;
  image.alt = alt;
  const attributes = viewerImageAttributes({
    name: `${alt}.png`,
    authoredSrc: `/assets/${alt}.png`,
    assetPath: `assets/${alt}.png`,
  });
  for (const [name, value] of Object.entries(attributes)) image.setAttribute(name, value);
  return image;
}

function element(tag: string, ...children: Node[]): HTMLElement {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function editorRoot(...children: Node[]): HTMLElement {
  const root = element('div', ...children);
  root.className = 'ProseMirror';
  return root;
}

describe("collecting a page's images for the viewer", () => {
  test('lists the images in reading order, starting from the one opened', () => {
    const second = pageImage('second');
    document.body.append(
      editorRoot(
        element('p', document.createTextNode('Before '), pageImage('first')),
        element('div', element('figure', second)),
        element('p', pageImage('third')),
      ),
    );

    const { images, index } = collectPageImages(second);

    expect(images.map((image) => image.alt)).toEqual(['first', 'second', 'third']);
    expect(index).toBe(1);
    expect(images[1]).toMatchObject({
      name: 'second.png',
      authoredSrc: '/assets/second.png',
      assetPath: 'assets/second.png',
      src: PIXEL,
    });
  });

  test('skips hidden images, images in collapsed sections and images that are not page images', () => {
    const opened = pageImage('shown');
    const hidden = pageImage('failed');
    hidden.hidden = true;
    const collapsed = element('div', pageImage('collapsed'));
    collapsed.style.display = 'none';
    const decoration = document.createElement('img');
    decoration.src = PIXEL;
    decoration.alt = 'decoration';
    document.body.append(
      editorRoot(element('p', opened), element('p', hidden), collapsed, decoration),
    );

    expect(collectPageImages(opened).images.map((image) => image.alt)).toEqual(['shown']);
  });

  test('pages across an embedded page in place, from whichever page the image was opened in', () => {
    const embedded = pageImage('embedded');
    document.body.append(
      editorRoot(
        element('p', pageImage('outer first')),
        element('section', editorRoot(element('p', embedded))),
        element('p', pageImage('outer last')),
      ),
    );

    const { images, index } = collectPageImages(embedded);

    expect(images.map((image) => image.alt)).toEqual(['outer first', 'embedded', 'outer last']);
    expect(index).toBe(1);
  });

  test("carries each image's CORS mode and referrer policy, and leaves out an image whose source the browser has not chosen yet", () => {
    const strict = pageImage('strict');
    strict.crossOrigin = 'anonymous';
    strict.referrerPolicy = 'no-referrer';
    const responsive = pageImage('responsive');
    responsive.loading = 'lazy';
    responsive.removeAttribute('src');
    responsive.srcset = 'http://127.0.0.1:9/photos/wide.png 2x';
    const unrendered = element('p', responsive);
    unrendered.style.display = 'none';
    document.body.append(editorRoot(element('p', strict), unrendered));

    const { images } = collectPageImages(strict);

    expect(images.map((image) => image.alt)).toEqual(['strict']);
    expect(images[0]).toMatchObject({ crossOrigin: 'anonymous', referrerPolicy: 'no-referrer' });
  });

  test('captions with the caption an image was given, else its alt text, else its title', () => {
    const given = pageImage('given');
    given.setAttribute('data-image-viewer-caption', 'Written for the viewer');
    const titled = pageImage('');
    titled.title = 'Only a title';
    document.body.append(editorRoot(element('p', pageImage('plain'), given, titled)));

    const captions = collectPageImages(given).images.map((image) => image.caption);

    expect(captions).toEqual(['plain', 'Written for the viewer', 'Only a title']);
  });

  test('paging collects the page again, so an image that appeared since the viewer opened is reached in order', () => {
    const first = pageImage('first');
    const late = pageImage('late');
    late.hidden = true;
    const last = pageImage('last');
    document.body.append(editorRoot(element('p', first), element('p', late), element('p', last)));
    const opened = collectPageImages(first);
    expect(opened.images.map((image) => image.alt)).toEqual(['first', 'last']);

    late.hidden = false;
    const next = pageFrom(opened, 'next');

    expect(next.images.map((image) => image.alt)).toEqual(['first', 'late', 'last']);
    expect(next.images[next.index]?.alt).toBe('late');
    expect(pageFrom(next, 'last').index).toBe(2);
    expect(pageFrom(next, 'first').index).toBe(0);
  });

  test('paging from an image that has left the page keeps the list it had', () => {
    const first = pageImage('first');
    const second = pageImage('second');
    document.body.append(editorRoot(element('p', first), element('p', second)));
    const opened = collectPageImages(first);
    first.remove();

    const next = pageFrom(opened, 'next');

    expect(next.images.map((image) => image.alt)).toEqual(['first', 'second']);
    expect(next.index).toBe(1);
  });

  test('paging from an image that is no longer shown keeps the list it had', () => {
    const first = pageImage('first');
    const second = pageImage('second');
    document.body.append(editorRoot(element('p', first), element('p', second)));
    const opened = collectPageImages(first);
    first.hidden = true;

    const next = pageFrom(opened, 'next');

    expect(next.images.map((image) => image.alt)).toEqual(['first', 'second']);
    expect(next.index).toBe(1);
  });

  test('an image outside any page opens on its own', () => {
    const lone = pageImage('lone');
    document.body.append(element('div', lone), element('div', pageImage('elsewhere')));

    expect(collectPageImages(lone)).toMatchObject({ index: 0, images: [{ alt: 'lone' }] });
  });
});

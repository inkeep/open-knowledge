import { Editor } from '@tiptap/core';
import { afterEach, expect, test } from 'vitest';
import { sharedExtensions } from './shared';

let editor: Editor | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  host?.remove();
  host = null;
});

test('HeadingAnchors gives each heading its slug as an id', () => {
  host = document.createElement('div');
  document.body.append(host);
  editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Alpha' }] },
        { type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text: 'Beta' }] },
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Gamma' }] },
      ],
    },
  });

  expect(Array.from(host.querySelectorAll('h1, h2, h3')).map((heading) => heading.id)).toEqual([
    'alpha',
    'beta',
    'gamma',
  ]);
});

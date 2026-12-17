import { afterEach, expect, onTestFinished, test } from 'vitest';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { triggerDownload } from './asset-download.ts';

interface ClickedLink {
  readonly href: string | null;
  readonly download: string;
}

function clickedLinks(): ClickedLink[] {
  const clicked: ClickedLink[] = [];
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  document.addEventListener(
    'click',
    (event) => {
      if (!(event.target instanceof HTMLAnchorElement)) return;
      event.preventDefault();
      clicked.push({ href: event.target.getAttribute('href'), download: event.target.download });
    },
    { capture: true, signal: controller.signal },
  );
  return clicked;
}

afterEach(() => {
  __resetPageListCacheForTests();
});

test('a browser download is saved under its name without control and bidi characters', () => {
  const clicked = clickedLinks();

  triggerDownload('/docs/invoice%E2%80%AEfdp.zip', 'invoice\u202Efdp.zip');

  expect(clicked).toEqual([{ href: '/docs/invoice%E2%80%AEfdp.zip', download: 'invoicefdp.zip' }]);
  expect(document.querySelectorAll('a')).toHaveLength(0);
});

test.each(['caf\u00e9 menu.txt', 'Screenshot 9.41\u202FAM.png', 'Q&A (draft), v2 @home.zip'])(
  '%j is saved under exactly its name',
  (name) => {
    const clicked = clickedLinks();

    triggerDownload('/docs/file', name);

    expect(clicked).toEqual([{ href: '/docs/file', download: name }]);
  },
);

function listStoredClasses(classes: Record<string, string>): void {
  setPageListCache({
    pages: new Set(),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    assetPaths: new Set(Object.keys(classes)),
    assetClasses: new Map(Object.entries(classes)),
  });
}

test.each([
  ['kinds/data.png', 'data.png', 'text', 'data.txt'],
  ['kinds/photo.jpeg', 'photo.jpeg', 'jpg', 'photo.jpg'],
  ['src/a.ts', 'a.ts', 'text', 'a.ts'],
  ['Makefile', 'Makefile', 'text', 'Makefile'],
  ['bin/tool.exe', 'tool.exe', 'generic', 'tool.exe'],
])(
  'a stored %s of class %s is saved under the name the server serves it as',
  (path, name, assetClass, saved) => {
    listStoredClasses({ [path]: assetClass });
    const clicked = clickedLinks();

    triggerDownload('/docs/file', name, path);

    expect(clicked).toEqual([{ href: '/docs/file', download: saved }]);
  },
);

test('a file the listing does not class is saved under its own name', () => {
  listStoredClasses({});
  const clicked = clickedLinks();

  triggerDownload('/docs/file', 'data.png', 'kinds/data.png');

  expect(clicked).toEqual([{ href: '/docs/file', download: 'data.png' }]);
});

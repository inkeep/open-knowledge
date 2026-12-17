import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { act, cleanup } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { EditorContent, useEditor } from '@tiptap/react';
import { afterEach, expect, type TestContext, test, vi } from 'vitest';
import { cdp, commands, page } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { RenderedDiffView } from '@/components/RenderedDiffView';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { PIXEL_PNG } from '@/lib/cloud-media-window.test-helper';
import { setBrowserSingleFileSession } from '@/lib/local-single-file-host';
import { computeRenderedDiff } from '@/test-utils/rendered-diff.test-helper';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import type { PathBytes } from '../../../tests/foundation/browser-path-bytes';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBareHtmlImageDecoration } from './bare-html-image-decoration';
import { setEditorPath } from './doc-context';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';

const documentPath = 'note';
const extensions = [
  ...scopeExtensionsToDocument(sharedExtensions, documentPath),
  createBareHtmlImageDecoration(documentPath),
];
const markdown = new MarkdownManager({ extensions });
const listing = pageListDouble({ assetPaths: new Set(['beach.png']) });

vi.mock('../../components/PageListContext', () => ({ useOptionalPageList: () => listing }));

function Note({ source, capture }: { source: string; capture?: (editor: Editor) => void }) {
  const editor = useEditor({
    content: markdown.parse(source),
    extensions,
    immediatelyRender: true,
    onBeforeCreate: ({ editor }) => {
      setEditorPath(editor, documentPath);
      capture?.(editor);
    },
  });
  return <EditorContent editor={editor} />;
}

async function showLoneFile(signal: AbortSignal) {
  const path = `/notes/${crypto.randomUUID()}/note.md`;
  const digest = await loneFileDigest(path);
  signal.throwIfAborted();
  vi.stubGlobal('okDesktop', { config: {}, windowKind: 'lone-file' });
  enterLoneFile(
    { origin: location.origin, documentName: documentPath, fileName: 'note.md', path },
    digest,
  );
}

async function openNote(source: string, signal: AbortSignal, capture?: (editor: Editor) => void) {
  await showLoneFile(signal);
  signal.throwIfAborted();
  renderWithI18n(<Note source={source} capture={capture} />);
}

function openBrowserSessionNote(source: string) {
  setBrowserSingleFileSession(true);
  renderWithI18n(<Note source={source} />);
}

function png(pathname: string): PathBytes {
  return {
    pathname,
    contentType: 'image/png',
    body: { base64: PIXEL_PNG.slice('data:image/png;base64,'.length) },
  };
}

function missing(pathname: string): PathBytes {
  return { pathname, status: 404, contentType: 'text/plain', body: '' };
}

async function serveImages(
  context: TestContext,
  ...responses: Parameters<typeof commands.servePathBytes>
) {
  const ready = commands.servePathBytes(...responses);
  context.onTestFinished(async () => {
    try {
      await ready;
    } finally {
      await commands.stopServingPathBytes();
    }
  });
  await ready;
  context.signal.throwIfAborted();
}

async function expectRendered(alt: string) {
  const visibleImage = page.getByRole('img', { name: alt, exact: true });
  await expect.element(visibleImage).toBeVisible();
  await expect.element(visibleImage).toHaveStyle({ opacity: '1' });
  await expect
    .poll(() => {
      const image = document.querySelector(`img[alt="${alt}"]`);
      return image instanceof HTMLImageElement ? image.naturalWidth : 0;
    })
    .toBeGreaterThan(0);
}

async function expectImageOutcome(alt: string, expected: 'rendered' | 'missing' | 'undisplayable') {
  const rendered = page.getByRole('img', { name: alt, exact: true });
  const missingLabel = `Image not found: ${alt}`;
  const failureLabel = `Image couldn't be displayed: ${alt}`;
  const placeholder = page
    .getByRole('img', { name: missingLabel, exact: true })
    .or(page.getByRole('img', { name: failureLabel, exact: true }));
  const outcome = expected === 'rendered' ? rendered.or(placeholder) : placeholder;
  await expect.element(outcome).toBeVisible();

  if (expected === 'rendered') {
    expect(outcome.element()).toHaveAccessibleName(alt);
    await expectRendered(alt);
  } else {
    expect(outcome.element()).toHaveAccessibleName(
      expected === 'missing' ? missingLabel : failureLabel,
    );
  }
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

test('renders an explicit nested Markdown image beside a scoped single-file listing', async (context) => {
  const path = `drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(`/${path}`));
  await openNote(`![map](${path})`, context.signal);

  await expectRendered('map');
});

test('renders a nested Markdown image within a paragraph in a single-file window', async (context) => {
  const path = `drafts/${crypto.randomUUID()}/inline.png`;
  await serveImages(context, png(`/${path}`));
  await openNote(`An inline image ![inline map](${path}) in the note.`, context.signal);

  await expectRendered('inline map');
});

test('still renders the listed same-folder Markdown image', async (context) => {
  await serveImages(context, png('/beach.png'));
  await openNote('![beach](beach.png)', context.signal);

  await expectRendered('beach');
});

test('keeps the missing-image message for an unlisted rooted wiki image', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(`![[${path}|Wiki map]]`, context.signal);

  await expect.element(page.getByRole('img', { name: 'Image not found: Wiki map' })).toBeVisible();
});

test('keeps inline wiki image and link behavior in a single-file note', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(
    `See <WikiEmbedImage src="${path}" alt="Inline image" /> and ![[${path}|Inline link]] here.`,
    context.signal,
  );

  await expectImageOutcome('Inline image', 'missing');
  await expect.element(page.getByText('Inline link', { exact: true })).toBeVisible();
  expect(page.getByRole('img', { name: /Inline link$/ }).elements()).toHaveLength(0);
});

test('keeps the wiki file listing decision for a deleted image in rendered diff', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await showLoneFile(context.signal);
  context.signal.throwIfAborted();
  const diff = computeRenderedDiff(`Text.\n\n![[${path}|Removed map]]\n`, 'Text.\n');
  if (!diff.ok) expect.unreachable(`Could not render the diff: ${diff.reason}`);
  renderWithI18n(<RenderedDiffView diff={diff} documentPath={documentPath} />);

  await expectImageOutcome('Removed map', 'missing');
});

test('keeps the missing-image message for an absent nested Markdown image', async (context) => {
  const path = `drafts/${crypto.randomUUID()}/absent.png`;
  await serveImages(context, missing(`/${path}`));
  await openNote(`![absent](${path})`, context.signal);

  await expect.element(page.getByRole('img', { name: 'Image not found: absent' })).toBeVisible();
});

test('renders a nested Markdown image in a browser single-file session', async (context) => {
  const path = `maps/${crypto.randomUUID()}/ridge.png`;
  await serveImages(context, png(`/${path}`));
  openBrowserSessionNote(`![ridge map](${path})`);

  await expectRendered('ridge map');
});

test('shows the missing-image message for an absent nested Markdown image in a browser single-file session', async (context) => {
  const path = `maps/${crypto.randomUUID()}/absent.png`;
  await serveImages(context, missing(`/${path}`));
  openBrowserSessionNote(`![absent map](${path})`);

  await expectImageOutcome('absent map', 'missing');
});

test.for([
  { description: 'an absent', present: false },
  { description: 'a present', present: true },
])(
  'shows a display failure when $description nested image cannot be reached',
  async ({ present }, context) => {
    const path = `/dist/${crypto.randomUUID()}/map.png`;
    await serveImages(context, present ? png(path) : missing(path));
    const session = cdp();
    const load = () => fetch(path, { cache: 'no-store', signal: context.signal });
    const setup = (async () => {
      expect((await load()).status).toBe(present ? 200 : 404);
      context.signal.throwIfAborted();
      await session.send('Network.enable');
      context.signal.throwIfAborted();
      await session.send('Network.setBlockedURLs', { urls: [new URL(path, location.href).href] });
    })();
    context.onTestFinished(async () => {
      await setup.catch(() => {});
      try {
        await session.send('Network.setBlockedURLs', { urls: [] });
      } finally {
        await session.send('Network.disable');
      }
    });
    await setup;
    context.signal.throwIfAborted();
    await expect(load()).rejects.toThrow(TypeError);
    await openNote(`![unreadable](${path})`, context.signal);

    await expectImageOutcome('unreadable', 'undisplayable');
  },
);

test('renders a nested image tag written inline', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(
    `An image <img src="${path}" alt="inline JSX image" /> in the note.`,
    context.signal,
  );

  await expectImageOutcome('inline JSX image', 'rendered');
});

test.for([
  { caseName: 'a fresh target', sharedTarget: false },
  { caseName: 'a target already rendered in the note', sharedTarget: true },
])('zooms a corrected Markdown image using $caseName', async ({ sharedTarget }, context) => {
  const missingPath = `/drafts/${crypto.randomUUID()}/missing.png`;
  const target = `/drafts/${crypto.randomUUID()}/map.png`;
  const captured = Promise.withResolvers<Editor>();
  await serveImages(context, missing(missingPath), png(target));
  const sameTarget = sharedTarget
    ? `

![existing image](${target})`
    : '';
  await openNote(`![missing image](${missingPath})${sameTarget}`, context.signal, captured.resolve);
  await expect
    .element(page.getByRole('img', { name: 'Image not found: missing image' }))
    .toBeVisible();
  if (sharedTarget) await expectRendered('existing image');

  const editor = await captured.promise;
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', {
        props: { src: target, alt: 'corrected image' },
      })
      .run();
  });

  await expectRendered('corrected image');
  await expect
    .element(page.getByRole('button', { name: 'Expand image: corrected image' }))
    .toBeVisible();
  await page.getByRole('img', { name: 'corrected image', exact: true }).click();
  await expect
    .element(page.getByRole('dialog').getByRole('img', { name: 'corrected image' }))
    .toBeVisible();
});

test('keeps a failed replacement out of zoom during the file check', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/missing.png`;
  const alt = 'Switching map';
  const captured = Promise.withResolvers<Editor>();
  await serveImages(context, png('/beach.png'), missing(path));
  const release = Promise.withResolvers<void>();
  let rangeReply: { method: string; status: number } | undefined;
  const fetchBytes = globalThis.fetch;
  context.onTestFinished(() => release.resolve());
  stubApiRoutes({
    [path]: async (url, init) => {
      const response = await fetchBytes(url, init);
      if (new Headers(init?.headers).get('range') === 'bytes=0-0') {
        rangeReply = { method: init?.method ?? 'GET', status: response.status };
        await release.promise;
      }
      return response;
    },
  });
  await openNote(
    `<img src="/beach.png" alt="${alt}" loading="eager" width={320} height={96} />`,
    context.signal,
    captured.resolve,
  );
  await expectRendered(alt);
  const image = page.getByRole('img', { name: alt, exact: true });
  const expand = page.getByRole('button', { name: `Expand image: ${alt}` });
  const dialog = page.getByRole('dialog');
  await expect.element(expand).toBeVisible();
  await image.click();
  await expect.element(dialog.getByRole('img', { name: alt })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect.poll(() => dialog.elements().length).toBe(0);

  const editor = await captured.promise;
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', {
        props: { src: path, alt, loading: 'eager', width: 320, height: 96 },
      })
      .run();
  });
  await expect.poll(() => rangeReply).toEqual({ method: 'GET', status: 404 });
  await expect.element(page.getByRole('status', { name: 'Loading image' })).toBeVisible();
  expect.soft(expand.elements()).toHaveLength(0);
  expect.soft(image.elements()).toHaveLength(0);

  release.resolve();
  await expect
    .element(page.getByRole('img', { name: `Image not found: ${alt}`, exact: true }))
    .toBeVisible();
});

test('renders a nested Markdown image with a space in its filename in a single-file note', async (context) => {
  const path = `drafts/${crypto.randomUUID()}/travel%20map.png`;
  await serveImages(context, png(`/${path}`));
  await openNote(`![encoded map](${path})`, context.signal);

  await expectImageOutcome('encoded map', 'rendered');
});

test('keeps a native route out of the nested Markdown image lookup', async (context) => {
  const path = `/api/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(`![native route](${path})`, context.signal);

  await expect
    .element(page.getByRole('img', { name: 'Image not found: native route' }))
    .toBeVisible();
});

test('renders a hand-written compatibility image block beside a Markdown image', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(
    `![direct Markdown map](${path})

<CommonMarkImage src="${path}" alt="compatibility map" />`,
    context.signal,
  );

  await expectRendered('direct Markdown map');
  await expectImageOutcome('compatibility map', 'rendered');
});

test('renders nested Markdown images in task items in a single-file note', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(
    `- [x] ![checked task map](${path})
- [ ] ![open task map](${path})

> - [X] ![quoted task map](${path})

> <CommonMarkImage src="${path}" alt="quoted literal control" />`,
    context.signal,
  );

  await expectRendered('checked task map');
  await expectRendered('open task map');
  await expectRendered('quoted task map');
  await expectImageOutcome('quoted literal control', 'rendered');
});

test.for([
  {
    form: 'a full image reference',
    source: 'See ![map][location] here.\n\n[location]: IMAGE_PATH',
  },
  { form: 'a collapsed image reference', source: 'See ![map][] here.\n\n[map]: IMAGE_PATH' },
  { form: 'a shortcut image reference', source: 'See ![map] here.\n\n[map]: IMAGE_PATH' },
  { form: 'a self-closing image tag in a block', source: '<img src="IMAGE_PATH" alt="map" />' },
  { form: 'a bare image tag in a block', source: '<img src="IMAGE_PATH" alt="map">' },
  { form: 'a bare image tag in a paragraph', source: 'See <img src="IMAGE_PATH" alt="map"> here.' },
  {
    form: 'a saved aligned and resized image',
    source: '<img src="IMAGE_PATH" alt="map" align="right" width={144} />',
  },
])('renders $form pointing to a nested file', async ({ source }, context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  await openNote(source.replace('IMAGE_PATH', path), context.signal);

  await expectImageOutcome('map', 'rendered');
});

test('renders a nested Markdown image when its preliminary status check is unavailable', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  await serveImages(context, png(path));
  const fetchBytes = globalThis.fetch;
  stubApiRoutes({
    [path]: (url, init) =>
      init?.method === 'HEAD' ? new Response(null, { status: 503 }) : fetchBytes(url, init),
  });
  expect((await fetch(path, { method: 'HEAD' })).status).toBe(503);
  await openNote(`![map](${path})`, context.signal);

  await expectImageOutcome('map', 'rendered');
});

test.for([
  { reason: 'undecodable bytes', status: 200, contentType: 'image/png' },
  { reason: 'a service error', status: 503, contentType: 'text/plain' },
])(
  'shows a display failure for a nested image with $reason',
  async ({ status, contentType }, context) => {
    const path = `/drafts/${crypto.randomUUID()}/map.png`;
    await serveImages(context, { pathname: path, status, contentType, body: 'unavailable' });
    await openNote(`<img src="${path}" alt="map" />`, context.signal);

    await expectImageOutcome('map', 'undisplayable');
  },
);

test('renders a responsive image whose selected file exists and whose fallback is absent', async (context) => {
  const dir = `/drafts/${crypto.randomUUID()}`;
  const selected = `${dir}/map.png`;
  const fallback = `${dir}/missing.png`;
  await serveImages(context, png(selected), missing(fallback));
  await openNote(
    `<img src="${fallback}" srcset="${selected} 1x" alt="responsive map" />`,
    context.signal,
  );

  await expectImageOutcome('responsive map', 'rendered');
});

test('shows a missing responsive image when its selected file is absent and its fallback exists', async (context) => {
  const selected = `/drafts/${crypto.randomUUID()}/missing.png`;
  await serveImages(context, png('/beach.png'), missing(selected));
  await openNote(
    `<img src="/beach.png" srcset="${selected} 1x" alt="responsive map" />`,
    context.signal,
  );

  await expectImageOutcome('responsive map', 'missing');
});

test('shows the missing-image message for a selected sibling with a valid nested fallback', async (context) => {
  const fallback = `/drafts/${crypto.randomUUID()}/fallback.png`;
  const selected = '/missing-sibling.png';
  await serveImages(context, png(fallback), missing(selected));
  await openNote(
    `<img src="${fallback}" srcset="${selected} 1x" alt="responsive sibling" />`,
    context.signal,
  );

  await expectImageOutcome('responsive sibling', 'missing');
  const image = document.querySelector<HTMLImageElement>('img[alt="responsive sibling"]');
  expect(image?.currentSrc).toBe(new URL(selected, location.origin).href);
  const placeholder = page.getByRole('img', { name: 'Image not found: responsive sibling' });
  const caption = placeholder.element().querySelector('[title]');
  expect(caption).toBeVisible();
  expect(caption?.textContent).toBe('missing-sibling.png');
  expect(caption).toHaveAttribute('title', 'missing-sibling.png');
});

test('names the selected missing file in the responsive image placeholder', async (context) => {
  const dir = `/drafts/${crypto.randomUUID()}`;
  const selected = `${dir}/missing.png`;
  const first = `${dir}/small.png`;
  await serveImages(context, png('/beach.png'), png(first), missing(selected));
  await openNote(
    `<img src="/beach.png" srcset="${first} 0.1x, ${selected} 1x" alt="" />`,
    context.signal,
  );

  const placeholder = page.getByRole('img', { name: /^Image not found:/ });
  await expect.element(placeholder).toBeVisible();
  const image = document.querySelector('img[srcset]');
  expect(image).toBeInstanceOf(HTMLImageElement);
  expect(image instanceof HTMLImageElement && new URL(image.currentSrc).pathname).toBe(selected);

  const target = selected.slice(1);
  const pathText = placeholder.element().querySelector('[title]');
  expect.soft(pathText).toBeVisible();
  expect.soft(pathText?.textContent).toBe(target);
  expect.soft(pathText).toHaveAttribute('title', target);
  expect.soft(placeholder.element()).toHaveAccessibleName(`Image not found: ${target}`);
});

test.for([
  { name: 'authored alternative text', alt: 'Travel map' },
  { name: 'empty alternative text', alt: '' },
])('uses the displayed filename with $name', async ({ alt }, context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const target = path.slice(1);
  const visible = 'drafts/Travel map.png';
  const replace = String.prototype.replace;
  const displaySpelling = vi.spyOn(String.prototype, 'replace');
  context.onTestFinished(() => {
    displaySpelling.mockRestore();
  });
  displaySpelling.mockImplementation(function (this: string, search, replacement) {
    if (this === target && search instanceof RegExp && typeof replacement === 'function')
      return visible;
    return Reflect.apply(replace, this, [search, replacement]);
  });
  expect(escapeNameForDisplay(target)).toBe(visible);
  await serveImages(context, missing(path));
  await openNote(`<img src="${path}" alt="${alt}" />`, context.signal);

  const placeholder = page.getByRole('img', { name: /^Image not found:/ });
  await expect.element(placeholder).toBeVisible();
  const image = document.querySelector<HTMLImageElement>('img[src]');
  expect(image?.currentSrc).toBe(new URL(path, location.origin).href);
  const caption = placeholder.element().querySelector('[title]');
  expect.soft(caption).toBeVisible();
  expect.soft(caption?.textContent).toBe(visible);
  expect.soft(caption).toHaveAttribute('title', visible);
  expect.soft(placeholder.element()).toHaveAccessibleName(`Image not found: ${alt || visible}`);
  if (alt) expect.soft(placeholder.element()).toHaveAccessibleDescription(visible);
  else expect(placeholder.element()).not.toHaveAccessibleDescription();
});

test.for([
  {
    selection: 'image is inline data',
    selected: 'data:image/png;base64,AA==',
    width: 0,
  },
  {
    selection: 'inline image decodes',
    selected: PIXEL_PNG,
    width: 1,
  },
])(
  'keeps the listing verdict when the selected $selection',
  async ({ selected, width }, context) => {
    const fallback = `/drafts/${crypto.randomUUID()}/fallback.png`;
    await serveImages(context, png(fallback));
    await openNote(
      `<img src="${fallback}" srcset="${selected} 1x" loading="eager" alt="inline data" />`,
      context.signal,
    );

    await expect
      .poll(() => {
        const image = document.querySelector<HTMLImageElement>('img[alt="inline data"]');
        return image?.complete && image.currentSrc === selected ? image.naturalWidth : undefined;
      })
      .toBe(width);
    const outcome = page.getByRole('img', { name: /inline data$/ });
    await expect.element(outcome).toHaveAccessibleName('Image not found: inline data');
    await expect.element(outcome).toBeVisible();
  },
);

test('updates the failure message after a new image request at the same address', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const alt = 'same address';
  const props = { src: path, alt, loading: 'eager' };
  const captured = Promise.withResolvers<Editor>();
  await serveImages(context, { pathname: path, status: 503, contentType: 'text/plain', body: '' });
  const address = new URL(path, location.origin).href;
  const failedModes = new Set<string | null>();
  const recordFailure = (event: Event) => {
    const image = event.target;
    if (event.isTrusted && image instanceof HTMLImageElement && image.currentSrc === address)
      failedModes.add(image.crossOrigin);
  };
  context.onTestFinished(() => document.removeEventListener('error', recordFailure, true));
  document.addEventListener('error', recordFailure, true);
  await openNote(
    `<img src="${path}" alt="${alt}" loading="eager" />`,
    context.signal,
    captured.resolve,
  );
  await expectImageOutcome(alt, 'undisplayable');
  await expect.poll(() => failedModes.has(null)).toBe(true);
  const editor = await captured.promise;
  await serveImages(context, missing(path));
  expect((await fetch(path, { cache: 'no-store' })).status).toBe(404);
  context.signal.throwIfAborted();
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', {
        props: { ...props, crossorigin: 'anonymous' },
      })
      .run();
  });

  await expect.poll(() => failedModes.has('anonymous')).toBe(true);
  const outcome = page.getByRole('img', { name: /same address$/ });
  await expect.element(outcome).toHaveAccessibleName(`Image not found: ${alt}`);
  await expect.element(outcome).toBeVisible();
});

test('updates the failure message after a referrer policy change at the same address', async (context) => {
  const path = `/drafts/${crypto.randomUUID()}/map.png`;
  const alt = 'Updated map';
  const props = { src: path, alt, loading: 'eager' };
  const address = new URL(path, location.origin).href;
  const captured = Promise.withResolvers<Editor>();
  const failedImages = new Map<string, HTMLImageElement>();
  const recordFailure = (event: Event) => {
    const image = event.target;
    if (event.isTrusted && image instanceof HTMLImageElement && image.currentSrc === address)
      failedImages.set(image.referrerPolicy, image);
  };
  context.onTestFinished(() => document.removeEventListener('error', recordFailure, true));
  document.addEventListener('error', recordFailure, true);
  await serveImages(context, { pathname: path, contentType: 'image/png', body: 'not an image' });
  const fetchBytes = globalThis.fetch;
  const readReplies: { method: string; status: number }[] = [];
  stubApiRoutes({
    [path]: async (url, init) => {
      const response = await fetchBytes(url, init);
      if (new Headers(init?.headers).get('range') === 'bytes=0-0')
        readReplies.push({ method: init?.method ?? 'GET', status: response.status });
      return response;
    },
  });
  await openNote(
    `<img src="${path}" alt="${alt}" loading="eager" />`,
    context.signal,
    captured.resolve,
  );
  await expectImageOutcome(alt, 'undisplayable');
  await expect.poll(() => failedImages.has('')).toBe(true);
  expect(readReplies).toEqual([{ method: 'GET', status: 200 }]);
  const editor = await captured.promise;
  await serveImages(context, missing(path));
  expect((await fetch(path, { cache: 'no-store', signal: context.signal })).status).toBe(404);
  context.signal.throwIfAborted();
  act(() => {
    editor
      .chain()
      .setNodeSelection(0)
      .updateAttributes('jsxComponent', { props: { ...props, referrerpolicy: 'no-referrer' } })
      .run();
  });

  await expect.poll(() => failedImages.has('no-referrer')).toBe(true);
  expect(failedImages.get('no-referrer')).toBe(failedImages.get(''));
  const outcome = page.getByRole('img', { name: /Updated map$/ });
  await expect.element(outcome).toHaveAccessibleName(`Image not found: ${alt}`);
  await expect.element(outcome).toBeVisible();
  expect(readReplies).toEqual([
    { method: 'GET', status: 200 },
    { method: 'GET', status: 404 },
  ]);
});

expectPageListDoublesToConform('useOptionalPageList');

import { HocuspocusProvider } from '@hocuspocus/provider';
import { readFmMap } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { UploadFailedError } from '@/editor/image-upload/upload-failure';
import type { uploadFile } from '@/editor/image-upload/upload-file';
import { getBrainScope, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

type UploadResult = Awaited<ReturnType<typeof uploadFile>>;

const uploads: PromiseWithResolvers<UploadResult>[] = [];

vi.mock('@/editor/image-upload/upload-file', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/image-upload/upload-file')>()),
  uploadFile: () => {
    const upload = Promise.withResolvers<UploadResult>();
    uploads.push(upload);
    return upload.promise;
  },
}));

const { PageHeader } = await import('./PageHeader');
const { PropertyPanel } = await import('./PropertyPanel');
const { PropertyProvider } = await import('./PropertyContext');

const PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const PIXEL_PNG = Uint8Array.from(atob(PIXEL_PNG_BASE64), (char) => char.charCodeAt(0));
const PREVIOUS_COVER = `${location.origin}/previous-cover.png`;
const UPLOADED_COVER = `${location.origin}/uploaded-cover.png`;
const OTHER_COVER = `${location.origin}/other-cover.png`;
const NEVER_LOADS = `${location.origin}/never-loads.png`;
const UPLOADED_ASSET = '/assets/uploaded-cover.png';
const providers: HocuspocusProvider[] = [];

const servedImage = (pathname: string) => ({
  pathname,
  contentType: 'image/png',
  body: { base64: PIXEL_PNG_BASE64 },
});

beforeEach(async () => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  await commands.servePathBytes(
    servedImage('/previous-cover.png'),
    servedImage('/uploaded-cover.png'),
    servedImage('/other-cover.png'),
    servedImage('/v1/brains/local/assets/download'),
    { pathname: '/never-loads.png', contentType: 'text/plain', body: 'not an image', status: 404 },
  );
});

afterEach(async () => {
  for (const upload of uploads.splice(0))
    upload.reject(new UploadFailedError('test over', 'refused'));
  cleanup();
  for (const provider of providers.splice(0)) provider.destroy();
  __resetFileOpsCapabilityStoreForTests();
  await commands.stopServingPathBytes();
});

function pageWithCover(cover: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:1/collab',
    name: `cover-preview-${crypto.randomUUID()}`,
    autoConnect: false,
  });
  providers.push(provider);
  provider.document.transact(() => {
    provider.document.getText('source').insert(0, `---\ncover: ${cover}\n---\n\nBody\n`);
  });
  return provider;
}

function Page({
  provider,
  visible = true,
  open = true,
  bannerFarBelow = false,
}: {
  provider: HocuspocusProvider;
  visible?: boolean;
  open?: boolean;
  bannerFarBelow?: boolean;
}) {
  if (!open) return null;
  return (
    <TooltipProvider>
      <PropertyProvider>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          {bannerFarBelow ? null : <PageHeader provider={provider} />}
          <PropertyPanel provider={provider} />
          {bannerFarBelow ? (
            <div style={{ paddingTop: 20000 }}>
              <PageHeader provider={provider} />
            </div>
          ) : null}
        </Activity>
      </PropertyProvider>
    </TooltipProvider>
  );
}

function renderPage(options: { bannerFarBelow?: boolean; cover?: string } = {}) {
  const provider = pageWithCover(options.cover ?? PREVIOUS_COVER);
  const view = renderWithI18n(<Page provider={provider} {...options} />);
  return {
    provider,
    hide: () => view.rerender(<Page provider={provider} visible={false} {...options} />),
    reveal: () => view.rerender(<Page provider={provider} {...options} />),
  };
}

function savedFrontmatter(provider: HocuspocusProvider): Record<string, unknown> {
  return readFmMap(provider.document.getText('source').toString());
}

function savedCover(provider: HocuspocusProvider): unknown {
  return savedFrontmatter(provider).cover;
}

function setCoverElsewhere(provider: HocuspocusProvider, cover: string) {
  const source = provider.document.getText('source');
  const text = source.toString();
  const line = text.match(/^cover: .*$/m);
  if (line?.index === undefined) throw new Error('the page has no cover line');
  provider.document.transact(() => {
    source.delete(line.index ?? 0, line[0].length);
    source.insert(line.index ?? 0, `cover: ${cover}`);
  });
}

function png(extraBytes = 0): File {
  return new File([PIXEL_PNG, new Uint8Array(extraBytes)], 'cover.png', { type: 'image/png' });
}

function pick(file: File = png()) {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the cover file input did not render');
  const picked = new DataTransfer();
  picked.items.add(file);
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function banner(): HTMLElement | null {
  return screen.queryByTestId('page-header-cover');
}

function thumbnail(): HTMLElement {
  return screen.getByRole('button', { name: 'Replace cover' });
}

function imagesIn(surface: Element | null): HTMLImageElement[] {
  return surface === null ? [] : [...surface.querySelectorAll('img')];
}

function shownIn(surface: Element | null): string | null {
  return imagesIn(surface).at(-1)?.getAttribute('src') ?? null;
}

function hasPickedImage(surface: Element | null): boolean {
  return imagesIn(surface).some((image) => image.getAttribute('src')?.startsWith('blob:'));
}

function paintsAnImage(surface: Element | null): boolean {
  return imagesIn(surface).some((image) => image.complete && image.naturalWidth > 0);
}

async function readableBytes(src: string | null): Promise<number | null> {
  if (src === null) return null;
  return fetch(src).then(
    (response) => (response.ok ? response.arrayBuffer().then((bytes) => bytes.byteLength) : null),
    () => null,
  );
}

function pickedBytesIn(surface: () => Element | null): () => Promise<number | null> {
  return async () => {
    const src = shownIn(surface());
    return src?.startsWith('blob:') ? readableBytes(src) : null;
  };
}

async function settleUploadAnswer(upload: PromiseWithResolvers<UploadResult> | undefined) {
  await upload?.promise.catch(() => {});
  await new Promise((resolve) => requestAnimationFrame(resolve));
}

function watchFrames(surface: () => Element | null) {
  const frames: boolean[] = [];
  let watching = true;
  const sample = () => {
    if (!watching) return;
    frames.push(paintsAnImage(surface()));
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
  return {
    stop() {
      watching = false;
      return frames;
    },
  };
}

test('a picked cover shows in the page banner and the cover preview before its upload finishes', async () => {
  const { provider } = renderPage();
  await expect.poll(() => shownIn(banner())).toBe(PREVIOUS_COVER);

  pick();

  await expect.poll(() => uploads).toHaveLength(1);
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);
  expect(savedCover(provider)).toBe(PREVIOUS_COVER);
  const slider = screen.getByRole('slider', { name: 'Cover focal position' });
  expect(slider.getAttribute('aria-disabled')).toBe('true');
  slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  await new Promise((resolve) => requestAnimationFrame(resolve));
  expect(savedFrontmatter(provider).cover_y).toBeUndefined();
});

test.each([
  { shape: 'a link', answer: () => `${UPLOADED_COVER}?copy=${crypto.randomUUID()}` },
  { shape: 'a path in the brain', answer: () => UPLOADED_ASSET },
])(
  'the uploaded cover, saved as $shape, takes over from the picked one in the banner with no empty frame',
  async ({ answer }) => {
    const uploaded = answer();
    const { provider } = renderPage();
    pick();
    await expect.poll(() => paintsAnImage(banner())).toBe(true);
    expect(hasPickedImage(banner())).toBe(true);
    const frames = watchFrames(banner);

    uploads[0]?.resolve({ url: uploaded });

    await expect.poll(() => savedCover(provider)).toBe(uploaded);
    await expect.poll(() => hasPickedImage(banner())).toBe(false);
    await expect.poll(() => hasPickedImage(thumbnail())).toBe(false);
    expect(decodeURIComponent(shownIn(banner()) ?? '')).toContain('uploaded-cover.png');
    expect(paintsAnImage(banner())).toBe(true);
    const sampled = frames.stop();
    expect(sampled.length).toBeGreaterThan(0);
    expect(sampled.filter((painted) => !painted)).toHaveLength(0);
  },
);

test('each surface keeps the picked cover until its own copy of the uploaded cover has loaded', async () => {
  const notYetCached = `${UPLOADED_COVER}?copy=${crypto.randomUUID()}`;
  renderPage({ bannerFarBelow: true });
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  uploads[0]?.resolve({ url: notYetCached });

  await expect.poll(() => shownIn(thumbnail())).toBe(notYetCached);
  await expect.poll(() => paintsAnImage(thumbnail())).toBe(true);
  expect(banner()?.querySelector(`img[src="${notYetCached}"]`)).not.toBeNull();
  expect(await pickedBytesIn(banner)()).toBe(PIXEL_PNG.byteLength);

  banner()?.scrollIntoView();

  await expect.poll(() => shownIn(banner())).toBe(notYetCached);
  expect(paintsAnImage(banner())).toBe(true);
});

test('an uploaded cover that fails to load ends the preview in both and shows the saved cover', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);

  uploads[0]?.resolve({ url: NEVER_LOADS });

  await expect.poll(() => savedCover(provider)).toBe(NEVER_LOADS);
  await expect.poll(() => shownIn(banner())).toBe(NEVER_LOADS);
  await expect.poll(() => shownIn(thumbnail())).toBe(NEVER_LOADS);
  expect(hasPickedImage(banner())).toBe(false);
  expect(hasPickedImage(thumbnail())).toBe(false);
});

test('a page closed while its cover uploads opens again with its saved cover and no picked one', async () => {
  const provider = pageWithCover(PREVIOUS_COVER);
  const view = renderWithI18n(<Page provider={provider} />);
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  view.rerender(<Page provider={provider} open={false} />);
  uploads[0]?.resolve({ url: UPLOADED_COVER });
  await settleUploadAnswer(uploads[0]);
  view.rerender(<Page provider={provider} />);

  await expect.poll(() => shownIn(banner())).toBe(PREVIOUS_COVER);
  expect(hasPickedImage(banner())).toBe(false);
  expect(hasPickedImage(thumbnail())).toBe(false);
  expect(savedCover(provider)).toBe(PREVIOUS_COVER);
});

test('a refused cover upload puts the previous cover back in both and says why', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  uploads[0]?.reject(new UploadFailedError('That image is too large.', 'refused'));

  await expect.poll(() => shownIn(banner())).toBe(PREVIOUS_COVER);
  await expect.poll(() => shownIn(thumbnail())).toBe(PREVIOUS_COVER);
  expect(screen.getByRole('alert').textContent).toBe('That image is too large.');
  expect(savedCover(provider)).toBe(PREVIOUS_COVER);
});

test('a cover upload that fails without an answer puts the previous cover back in both', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);

  uploads[0]?.reject(new TypeError('Failed to fetch'));

  await expect.poll(() => shownIn(banner())).toBe(PREVIOUS_COVER);
  await expect.poll(() => shownIn(thumbnail())).toBe(PREVIOUS_COVER);
  expect(screen.getByRole('alert').textContent).toBe('Upload failed — please try again');
  expect(savedCover(provider)).toBe(PREVIOUS_COVER);
});

test('clearing the cover while its upload runs keeps it cleared when the upload lands', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);

  screen.getByRole('button', { name: 'Clear cover' }).click();

  await expect.poll(() => savedCover(provider) ?? '').toBe('');
  uploads[0]?.resolve({ url: UPLOADED_COVER });
  await settleUploadAnswer(uploads[0]);
  expect(savedCover(provider) ?? '').toBe('');
  expect(banner()).toBeNull();
  expect(thumbnail().querySelector('img')).toBeNull();
});

test('removing the cover property while its upload runs takes the picked cover away and keeps the property removed', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);

  screen.getByRole('button', { name: 'Remove cover' }).click();

  await expect.poll(() => savedCover(provider)).toBeUndefined();
  await expect.poll(() => banner()).toBeNull();
  uploads[0]?.resolve({ url: UPLOADED_COVER });
  await settleUploadAnswer(uploads[0]);
  expect(savedCover(provider)).toBeUndefined();
  expect(banner()).toBeNull();
});

test('a cover set elsewhere while the upload runs wins over the upload', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  setCoverElsewhere(provider, OTHER_COVER);

  await expect.poll(() => shownIn(banner())).toBe(OTHER_COVER);
  await expect.poll(() => shownIn(thumbnail())).toBe(OTHER_COVER);
  uploads[0]?.resolve({ url: UPLOADED_COVER });
  await settleUploadAnswer(uploads[0]);
  expect(savedCover(provider)).toBe(OTHER_COVER);
  expect(shownIn(banner())).toBe(OTHER_COVER);
});

test('a cover set elsewhere just as the upload answers wins over the upload', async () => {
  const { provider } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  setCoverElsewhere(provider, OTHER_COVER);
  uploads[0]?.resolve({ url: UPLOADED_COVER });
  await settleUploadAnswer(uploads[0]);

  expect(savedCover(provider)).toBe(OTHER_COVER);
  await expect.poll(() => shownIn(banner())).toBe(OTHER_COVER);
  await expect.poll(() => shownIn(thumbnail())).toBe(OTHER_COVER);
});

test('a cover picked over a cover that is not a link is saved when its upload lands', async () => {
  const { provider } = renderPage({ cover: '\n  image: old-cover.png' });
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);

  uploads[0]?.resolve({ url: UPLOADED_COVER });

  await expect.poll(() => savedCover(provider)).toBe(UPLOADED_COVER);
  await expect.poll(() => shownIn(banner())).toBe(UPLOADED_COVER);
});

test('a cover picked after clearing one that is still uploading wins over it', async () => {
  const { provider } = renderPage();
  pick(png());
  await expect.poll(() => uploads).toHaveLength(1);
  screen.getByRole('button', { name: 'Clear cover' }).click();
  await expect.poll(() => savedCover(provider) ?? '').toBe('');

  pick(png(1));
  await expect.poll(() => uploads).toHaveLength(2);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength + 1);

  uploads[0]?.resolve({ url: NEVER_LOADS });
  await settleUploadAnswer(uploads[0]);
  expect(savedCover(provider) ?? '').toBe('');
  expect(await pickedBytesIn(banner)()).toBe(PIXEL_PNG.byteLength + 1);
  expect(await pickedBytesIn(thumbnail)()).toBe(PIXEL_PNG.byteLength + 1);

  uploads[1]?.resolve({ url: UPLOADED_COVER });

  await expect.poll(() => savedCover(provider)).toBe(UPLOADED_COVER);
  await expect.poll(() => shownIn(banner())).toBe(UPLOADED_COVER);
});

test('a picked cover stays readable in both after its page is hidden and shown again mid-upload', async () => {
  const { hide, reveal } = renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);

  hide();
  reveal();

  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);
});

test('leaving the brain mid-upload takes the picked cover away and releases its image', async () => {
  const scope = getBrainScope();
  onTestFinished(() => initializeBrainScope(scope));
  renderPage();
  pick();
  await expect.poll(pickedBytesIn(banner)).toBe(PIXEL_PNG.byteLength);
  await expect.poll(pickedBytesIn(thumbnail)).toBe(PIXEL_PNG.byteLength);
  const pickedImages = [shownIn(banner()), shownIn(thumbnail())];

  switchBrainScope({ brainPath: '/brains/another' });

  await expect.poll(() => shownIn(banner())).toBe(PREVIOUS_COVER);
  await expect.poll(() => shownIn(thumbnail())).toBe(PREVIOUS_COVER);
  for (const src of pickedImages) await expect.poll(() => readableBytes(src)).toBeNull();
});

import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { assetRoutePath } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { AssetPreview } from './AssetPreview';

withAppStylesheet();

const PDF = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>
endobj
xref
0 4
0000000000 65535 f
0000000009 00000 n
0000000058 00000 n
0000000115 00000 n
trailer
<< /Size 4 /Root 1 0 R >>
startxref
186
%%EOF
`;
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const WAV = 'UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

function preview(assetPath: string, mediaKind: Parameters<typeof AssetPreview>[0]['mediaKind']) {
  return (
    <div style={{ width: 640, height: 420 }}>
      <AssetPreview assetPath={assetPath} mediaKind={mediaKind} />
    </div>
  );
}

async function serve(
  assetPath: string,
  contentType: string,
  body: Parameters<typeof commands.servePathBytes>[0]['body'],
) {
  const href = new URL(assetHref(assetPath), location.href);
  onTestFinished(async () => {
    cleanup();
    await commands.stopServingPathBytes();
  });
  await commands.servePathBytes({
    pathname: href.pathname,
    contentType,
    body,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function imageSlot() {
  return screen.getByTestId('image-slot');
}

async function imageLoaded(name: string) {
  const image = screen.getByAltText<HTMLImageElement>(name);
  await waitFor(() => {
    expect(image.complete).toBe(true);
    expect(image.naturalWidth).toBe(1);
    expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();
  });
}

describe('AssetPreview image loading-state placeholder (PRD-6638)', () => {
  test('renders a loading-state placeholder before the <img>.load event fires', async () => {
    const path = 'assets/loading.png';
    await serve(path, 'image/png', { base64: PNG });
    renderWithI18n(preview(path, 'image'));

    expect(screen.getByRole('status', { name: 'Loading image' })).toBeTruthy();
    await imageLoaded('loading.png');
  });

  test('reserves a 16:9 box before intrinsic dimensions are available', async () => {
    const path = 'assets/layout.png';
    await serve(path, 'image/png', { base64: PNG });
    renderWithI18n(preview(path, 'image'));

    const slot = imageSlot();
    const { width, height } = slot.getBoundingClientRect();
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(getComputedStyle(slot).aspectRatio).toBe('16 / 9');
    await imageLoaded('layout.png');
  });

  test('removes the placeholder and releases the aspect-ratio constraint after the inner <img>.load event fires', async () => {
    const path = 'assets/loaded.png';
    await serve(path, 'image/png', { base64: PNG });
    renderWithI18n(preview(path, 'image'));

    expect(screen.getByTestId('image-loading-skeleton')).toBeTruthy();
    expect(getComputedStyle(imageSlot()).aspectRatio).toBe('16 / 9');
    await imageLoaded('loaded.png');
    expect(getComputedStyle(imageSlot()).aspectRatio).toBe('auto');
  });

  test('renders an <audio> player for mediaKind="audio"', async () => {
    const path = 'assets/song.wav';
    await serve(path, 'audio/wav', { base64: WAV });
    const { container } = renderWithI18n(preview(path, 'audio'));

    expect(container.querySelector('audio')?.controls).toBe(true);
    expect(container.querySelector('img, video, a[href]')).toBeNull();
  });

  test('loads the requested PDF in a viewer that fills the preview', async () => {
    const path = 'assets/paper.pdf';
    await serve(path, 'application/pdf', PDF);
    const requests = vi.spyOn(globalThis, 'fetch');
    onTestFinished(() => requests.mockRestore());
    const { container } = renderWithI18n(preview(path, 'pdf'));

    await expect.element(page.getByRole('textbox', { name: 'Page number' })).toBeVisible();
    const viewer = container.querySelector('.ok-pdf');
    const region = screen.getByRole('region', { name: 'paper.pdf' });
    assert(viewer);
    expect(region.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(viewer.getBoundingClientRect().height).toBe(region.getBoundingClientRect().height);
    expect(requests.mock.calls.map(([input]) => assetRoutePath(input))).toContain(path);
    expect(container.querySelector('img, video, audio')).toBeNull();
  });

  test('renders the "Open file" fallback for mediaKind=null', () => {
    const { container } = renderWithI18n(preview('assets/data.csv', null));

    expect(screen.getByRole('button', { name: 'Open file' })).toBeTruthy();
    expect(
      container.querySelector('a[href*="/assets/download"], img, audio, video, .ok-pdf'),
    ).toBeNull();
  });

  test('restores the placeholder when assetPath changes (sidebar asset switching)', async () => {
    const path = 'assets/first.png';
    await serve(path, 'image/png', { base64: PNG });
    const { rerender } = renderWithI18n(preview(path, 'image'));
    await imageLoaded('first.png');

    rerender(preview('assets/dog.png', 'image'));

    expect(screen.getByTestId('image-loading-skeleton')).toBeTruthy();
    expect(getComputedStyle(imageSlot()).aspectRatio).toBe('16 / 9');
    await imageLoaded('dog.png');
  });
});

describe('AssetPreview not-in-sidebar indicator', () => {
  test('a visible asset renders no indicator', () => {
    renderWithI18n(preview('assets/data.csv', null));
    expect(screen.getByRole('region', { name: 'data.csv' })).toBeTruthy();
    expect(screen.queryByTestId('not-in-sidebar-indicator')).toBeNull();
  });
});

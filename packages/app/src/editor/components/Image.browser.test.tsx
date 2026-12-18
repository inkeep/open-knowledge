import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';

withAppStylesheet();

let currentPageList: PageList | null = null;
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => currentPageList,
  };
});

beforeEach(() => {
  currentPageList = null;
});

const { Image } = await import('./Image');

describe('Image — loading-state placeholder', () => {
  afterEach(() => {
    cleanup();
  });

  test('renders a loading-state placeholder before the <img>.load event fires', () => {
    render(<Image src="/assets/cat.png" alt="" width={400} height={300} />);

    const skeleton = screen.queryByTestId('image-loading-skeleton');
    expect(skeleton).not.toBeNull();
  });

  test('reserves layout space matching intrinsic width/height before load', () => {
    render(<Image src="/assets/cat.png" alt="" width={400} height={300} />);

    const slot = screen.queryByTestId('image-slot') as HTMLElement | null;
    expect(slot).not.toBeNull();
    expect(slot?.style.width).toBe('400px');
    expect(slot?.getBoundingClientRect()).toMatchObject({ width: 400, height: 300 });
  });

  test('reserves layout space when width/height are passed as numeric strings (MDX descriptor path)', () => {
    render(<Image src="/assets/cat.png" alt="" width="400" height="300" />);

    const slot = screen.queryByTestId('image-slot') as HTMLElement | null;
    expect(slot).not.toBeNull();
    expect(slot?.style.width).toBe('400px');
    expect(slot?.getBoundingClientRect()).toMatchObject({ width: 400, height: 300 });
  });

  test('falls back to aspect-[16/9] when width is a non-numeric string (e.g. "100%")', () => {
    render(<Image src="/assets/cat.png" alt="" width="100%" height={300} />);

    const slot = screen.queryByTestId('image-slot') as HTMLElement | null;
    expect(slot).not.toBeNull();
    expect(slot?.style.width).toBeFalsy();
    const bounds = screen.getByTestId('image-slot').getBoundingClientRect();
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.width / bounds.height).toBeCloseTo(16 / 9, 2);
  });

  test('removes the placeholder after the inner <img>.load event fires', () => {
    const { container } = render(<Image src="/assets/cat.png" alt="" width={400} height={300} />);

    expect(screen.queryByTestId('image-loading-skeleton')).not.toBeNull();

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.load(img as HTMLImageElement);

    expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();
  });

  test('dismisses placeholder when the image is already complete at mount', async () => {
    const src = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    const cached = new window.Image();
    cached.src = src;
    await cached.decode();
    const { container } = render(
      <Image src={src} alt="" loading="eager" width={400} height={300} />,
    );
    expect(container.querySelector('img')?.complete).toBe(true);
    expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();
  });

  test('broken image always renders role=img + aria-label (alt="" no longer silences)', () => {
    const { container } = render(<Image src="/missing.png" alt="" width={400} height={300} />);
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBe('true');
    const overlay = slot.querySelector('[role="img"]');
    expect(overlay).not.toBeNull();
    expect(overlay?.getAttribute('aria-label')).toBe("Image couldn't be displayed: /missing.png");
    expect(slot.getAttribute('aria-hidden')).toBeNull();
    const img = slot.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.hasAttribute('hidden')).toBe(true);
    expect(img?.getAttribute('src')).toBe('/missing.png');
  });

  test('non-decorative broken image (alt="...") uses alt in the aria-label', () => {
    const { container } = render(
      <Image src="/missing.png" alt="a cat photo" width={400} height={300} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    const slot = screen.getByTestId('image-slot');
    const overlay = slot.querySelector('[role="img"]');
    expect(overlay?.getAttribute('aria-label')).toBe("Image couldn't be displayed: a cat photo");
    expect(slot.getAttribute('aria-hidden')).toBeNull();
    const img = slot.querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.hasAttribute('hidden')).toBe(true);
    expect(img?.getAttribute('src')).toBe('/missing.png');
  });

  test('renders a visible placeholder card after the inner <img>.error event fires (broken image)', () => {
    const { container } = render(
      <Image src="/missing-asset.png" alt="broken" width={400} height={300} />,
    );

    expect(screen.queryByTestId('image-loading-skeleton')).not.toBeNull();

    const img = container.querySelector('img');
    expect(img).not.toBeNull();
    fireEvent.error(img as HTMLImageElement);

    expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();
    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBe('true');
    expect(slot.textContent).toContain("Image couldn't be displayed");
    expect(slot.textContent).toContain('/missing-asset.png');
    expect(slot.tagName).toBe('SPAN');
    const imgAfterError = slot.querySelector('img');
    expect(imgAfterError).not.toBeNull();
    expect(imgAfterError?.getAttribute('src')).toBe('/missing-asset.png');
    expect(imgAfterError?.hasAttribute('hidden')).toBe(true);
  });

  test('error pill chrome is clipboard-opt-out; the mounted <img> is not', () => {
    const { container } = render(
      <Image src="/missing-asset.png" alt="broken" width={400} height={300} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);

    const slot = screen.getByTestId('image-slot');
    const optOut = slot.querySelector('[data-clipboard-omit="true"]');
    expect(optOut).not.toBeNull();
    expect(optOut?.textContent).toContain("Image couldn't be displayed");
    const img = slot.querySelector('img');
    expect(img?.getAttribute('data-clipboard-omit')).toBeNull();
  });

  test('restores the placeholder when src changes (e.g. AssetPreview switching assets)', () => {
    const { container, rerender } = render(
      <Image src="/assets/a.png" alt="" width={400} height={300} />,
    );

    const firstImg = container.querySelector('img');
    fireEvent.load(firstImg as HTMLImageElement);
    expect(screen.queryByTestId('image-loading-skeleton')).toBeNull();

    rerender(<Image src="/assets/b.png" alt="" width={400} height={300} />);

    expect(screen.queryByTestId('image-loading-skeleton')).not.toBeNull();
  });

  test('src change after an error clears the error placeholder', () => {
    const { container, rerender } = render(
      <Image src="/missing.png" alt="broken" width={400} height={300} />,
    );
    fireEvent.error(container.querySelector('img') as HTMLImageElement);
    expect(screen.getByTestId('image-slot').getAttribute('data-image-error')).toBe('true');

    rerender(<Image src="/assets/works.png" alt="works" width={400} height={300} />);
    expect(screen.getByTestId('image-slot').getAttribute('data-image-error')).toBeNull();
    expect(screen.queryByTestId('image-loading-skeleton')).not.toBeNull();
    const imgAfterRecovery = screen.getByTestId('image-slot').querySelector('img');
    expect(imgAfterRecovery?.hasAttribute('hidden')).toBe(false);
  });
});

describe('Image — target-existence wiring', () => {
  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
  });

  function seedInventory(
    assetPaths: string[],
    filePaths: string[] = [],
    uploadStates: [string, 'uploading' | 'incomplete'][] = [],
  ) {
    currentPageList = pageListDouble({
      assetPaths: new Set(assetPaths),
      filePaths: new Set(filePaths),
      uploadStates: new Map(uploadStates),
    });
  }

  test('a src the inventory does not contain renders "Image not found" with no load attempt', () => {
    seedInventory(['images/present.png']);
    render(<Image src="/images/ghost.png" alt="" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('not-found');
    expect(slot.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(
      'Image not found: /images/ghost.png',
    );
    const img = slot.querySelector('img');
    expect(img?.hasAttribute('hidden')).toBe(true);
    expect(img?.getAttribute('src')).toBe('/images/ghost.png');
  });

  test('a tracked src that loads shows the image with no placeholder', () => {
    seedInventory(['images/cat.png']);
    const { container } = render(<Image src="/images/cat.png" alt="" />);
    fireEvent.load(container.querySelector('img') as HTMLImageElement);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBeNull();
    expect(slot.querySelector('[role="img"]')).toBeNull();
  });

  test('a tracked src that fails to display says "couldn\'t be displayed", not missing', () => {
    seedInventory(['images/cat.png']);
    const { container } = render(<Image src="/images/cat.png" alt="" />);
    fireEvent.error(container.querySelector('img') as HTMLImageElement);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('undisplayable');
    expect(slot.querySelector('[role="img"]')?.textContent).toContain("couldn't be displayed");
  });

  test('a cloud project host with a settled empty inventory hides an unresolved src as "Image not found", the same as local', () => {
    window.history.replaceState(null, '', '/acme/knowledge-base');
    seedInventory([]);
    render(<Image src="/assets/sha256-abc.png" alt="" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('not-found');
    expect(slot.querySelector('img')?.hasAttribute('hidden')).toBe(true);
  });

  test('a cloud project host with the src in its inventory shows the image', () => {
    window.history.replaceState(null, '', '/acme/knowledge-base');
    seedInventory(['assets/sha256-abc.png']);
    render(<Image src="/assets/sha256-abc.png" alt="" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBeNull();
    const img = slot.querySelector('img');
    expect(img?.hasAttribute('hidden')).toBe(false);
    expect(img?.getAttribute('src')).toBe(
      '/v1/workspaces/acme/brains/knowledge-base/assets/download?path=%2Fassets%2Fsha256-abc.png',
    );
  });

  test('a cloud project host shows a stored image whose name ends in a space, requested under its exact name and version', () => {
    window.history.replaceState(null, '', '/acme/knowledge-base');
    currentPageList = pageListDouble({
      assetPaths: new Set(['shot.png ']),
      assetVersions: new Map([['shot.png ', 'v1']]),
    });
    render(<Image src="/shot.png " alt="shot.png" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBeNull();
    const img = slot.querySelector('img');
    expect(img?.hasAttribute('hidden')).toBe(false);
    expect(img?.getAttribute('src')).toBe(
      '/v1/workspaces/acme/brains/knowledge-base/assets/download?path=%2Fshot.png%20&etag=v1',
    );
  });

  test('a cloud project host requests every srcset candidate by query under the project prefix, like src', () => {
    window.history.replaceState(null, '', '/acme/knowledge-base');
    seedInventory(['assets/cat.png', 'assets/cat@2x.png']);
    render(
      <Image src="/assets/cat.png" srcset="/assets/cat.png 1x, /assets/cat@2x.png 2x" alt="" />,
    );

    expect(screen.getByTestId('image-slot').querySelector('img')?.getAttribute('srcset')).toBe(
      '/v1/workspaces/acme/brains/knowledge-base/assets/download?path=%2Fassets%2Fcat.png 1x, /v1/workspaces/acme/brains/knowledge-base/assets/download?path=%2Fassets%2Fcat%402x.png 2x',
    );
  });

  test('a local host with an empty inventory still hides an unresolved src as "Image not found"', () => {
    seedInventory([]);
    render(<Image src="/assets/sha256-abc.png" alt="" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error-kind')).toBe('not-found');
    expect(slot.querySelector('img')?.hasAttribute('hidden')).toBe(true);
  });

  test('a known asset the listing marks uploading shows "Uploading" and never requests its bytes', () => {
    seedInventory(['assets/clip.png'], [], [['assets/clip.png', 'uploading']]);
    const { container } = render(<Image src="/assets/clip.png" alt="" />);

    const placeholder = screen.getByTestId('asset-upload-placeholder');
    expect(placeholder.getAttribute('data-upload-state')).toBe('uploading');
    expect(placeholder.getAttribute('role')).toBe('status');
    expect(placeholder.textContent).toBe('Uploading');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.queryByTestId('image-slot')).toBeNull();
  });

  test('the same mounted image loads its src once the listing drops the upload state', () => {
    seedInventory(['assets/clip.png'], [], [['assets/clip.png', 'uploading']]);
    const { container, rerender } = render(<Image src="/assets/clip.png" alt="" />);
    expect(container.querySelector('img')).toBeNull();

    seedInventory(['assets/clip.png']);
    rerender(<Image src="/assets/clip.png" alt="" />);

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/assets/clip.png');
    expect(screen.getByTestId('image-slot').getAttribute('data-image-error')).toBeNull();
  });

  test('creating the target on disk heals "not found" to a fresh load', () => {
    seedInventory(['images/present.png']);
    const { rerender } = render(<Image src="/images/created.png" alt="" />);
    expect(screen.getByTestId('image-slot').getAttribute('data-image-error-kind')).toBe(
      'not-found',
    );

    seedInventory(['images/present.png', 'images/created.png']);
    rerender(<Image src="/images/created.png" alt="" />);

    const slot = screen.getByTestId('image-slot');
    expect(slot.getAttribute('data-image-error')).toBeNull();
    expect(screen.queryByTestId('image-loading-skeleton')).not.toBeNull();
  });
});

expectPageListDoublesToConform('useOptionalPageList');

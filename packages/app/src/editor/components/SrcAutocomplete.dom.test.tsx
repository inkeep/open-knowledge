import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';

type GlobalShims = typeof globalThis & {
  ResizeObserver?: unknown;
  DOMRect?: unknown;
};
const g = globalThis as GlobalShims;
if (g.ResizeObserver === undefined) {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  g.ResizeObserver = NoopResizeObserver;
}
const ElementProto = Element.prototype as Element & {
  hasPointerCapture?: () => boolean;
  releasePointerCapture?: () => void;
  scrollIntoView?: () => void;
};
ElementProto.hasPointerCapture ??= () => false;
ElementProto.releasePointerCapture ??= () => {};
ElementProto.scrollIntoView ??= () => {};

const stubAssetPaths = new Set<string>();
const stubPageListValue = pageListDouble({ assetPaths: stubAssetPaths });
vi.doMock('@/components/PageListContext', () => ({
  usePageList: () => stubPageListValue,
  useOptionalPageList: () => stubPageListValue,
}));

const { SrcAutocomplete } = await import('./SrcAutocomplete');

beforeEach(() => {
  stubAssetPaths.clear();
});

afterEach(() => {
  cleanup();
});

function getOptions(): HTMLButtonElement[] {
  return screen.queryAllByTestId('suggestion-option') as HTMLButtonElement[];
}

describe('SrcAutocomplete — open behavior', () => {
  test('click with zero matching assets → popover stays closed (no chrome flash)', () => {
    stubAssetPaths.add('docs/handbook.pdf');

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={() => {}}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.click(input);

    expect(getOptions()).toHaveLength(0);
  });

  test('descriptor accept filters assets before display (image accept → no mp4 in list)', () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/clip.mp4');

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={() => {}}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.click(input);

    const labels = getOptions().map((b) => b.textContent ?? '');
    expect(labels.some((t) => t.includes('photo.png'))).toBe(true);
    expect(labels.some((t) => t.includes('clip.mp4'))).toBe(false);
  });
});

describe('SrcAutocomplete — selection contract', () => {
  test('clicking a suggestion emits onChange with leading-slash server-absolute path', () => {
    stubAssetPaths.add('assets/photo.png');
    const onChange = vi.fn((_v: string) => {});

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.click(input);

    const option = getOptions()[0];
    if (!option) throw new Error('expected an option to render');
    fireEvent.mouseDown(option);

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/photo.png');
  });

  test('typing then Enter on the highlighted item emits onChange with the path', () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/banner.png');
    const onChange = vi.fn((_v: string) => {});

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/banner.png');
  });
});

describe('SrcAutocomplete — keyboard handling', () => {
  test('Escape closes the popover (subsequent click reopens it)', () => {
    stubAssetPaths.add('assets/photo.png');

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={() => {}}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.click(input);
    expect(getOptions().length).toBe(1);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(getOptions().length).toBe(0);

    fireEvent.click(input);
    expect(getOptions().length).toBe(1);
  });

  test('Enter with no matching suggestions does NOT call onChange (no phantom selection)', () => {
    const onChange = vi.fn((_v: string) => {});

    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });

  test('Enter with no highlighted suggestion calls onSubmit (Tab rename Enter-commits-and-closes)', () => {
    const onSubmit = vi.fn(() => {});
    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={() => {}}
        onSubmit={onSubmit}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );
    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.click(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test('Enter with a highlighted suggestion picks the suggestion, NOT onSubmit', () => {
    stubAssetPaths.add('assets/photo.png');
    const onChange = vi.fn((_v: string) => {});
    const onSubmit = vi.fn(() => {});
    render(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        onSubmit={onSubmit}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );
    const input = document.getElementById('prop-src') as HTMLInputElement;
    fireEvent.click(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('/assets/photo.png');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

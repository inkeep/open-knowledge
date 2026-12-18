import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core';
import { SKILL_FILE_ASSET_EXT, TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { SrcAutocomplete } from './SrcAutocomplete';

const { stubAssetPaths, stubAssetClasses, pageList } = vi.hoisted(() => {
  const paths = new Set<string>();
  const classes = new Map<string, string>();
  return { stubAssetPaths: paths, stubAssetClasses: classes, pageList: { value: null as unknown } };
});

vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageList.value,
  useOptionalPageList: () => pageList.value,
}));

beforeEach(() => {
  stubAssetPaths.clear();
  stubAssetClasses.clear();
  pageList.value = pageListDouble({ assetPaths: stubAssetPaths, assetClasses: stubAssetClasses });
});

afterEach(() => {
  cleanup();
});

async function openPicker(onChange: (value: string) => void = () => {}, onSubmit?: () => void) {
  renderWithI18n(
    <SrcAutocomplete
      id="prop-src"
      value=""
      onChange={onChange}
      onSubmit={onSubmit}
      accept={ALLOWED_IMAGE_MIME_TYPES}
    />,
  );
  await userEvent.click(screen.getByRole('combobox'));
  expect(document.activeElement).toBe(screen.getByRole('combobox'));
}

test('image accept leaves out an SVG the cloud stored without an image type, as the viewer does', async () => {
  stubAssetPaths.add('assets/icon.svg');
  stubAssetPaths.add('skills/demo/logo.svg');
  stubAssetPaths.add('notes/drawing.svg');
  stubAssetPaths.add('skills/demo/logo.png');
  stubAssetClasses.set('assets/icon.svg', 'svg');
  stubAssetClasses.set('skills/demo/logo.svg', SKILL_FILE_ASSET_EXT);
  stubAssetClasses.set('notes/drawing.svg', TEXT_ASSET_CLASS);
  stubAssetClasses.set('skills/demo/logo.png', SKILL_FILE_ASSET_EXT);

  await openPicker();

  await waitFor(() => expect(screen.queryAllByRole('option').length).toBeGreaterThan(0));
  const labels = screen.getAllByRole('option').map((option) => option.textContent ?? '');
  expect(labels.some((text) => text.includes('assets/icon.svg'))).toBe(true);
  expect(labels.some((text) => text.includes('skills/demo/logo.png'))).toBe(true);
  expect(labels.some((text) => text.includes('skills/demo/logo.svg'))).toBe(false);
  expect(labels.some((text) => text.includes('notes/drawing.svg'))).toBe(false);
});

test('picking a file whose name holds # or ? writes the src that names that file', async () => {
  stubAssetPaths.add('media/take #2?.png');
  stubAssetClasses.set('media/take #2?.png', 'png');
  const onChange = vi.fn<(value: string) => void>();

  await openPicker(onChange);
  await userEvent.click(await screen.findByRole('option', { name: /take #2\?\.png/ }));

  expect(onChange).toHaveBeenLastCalledWith('/media/take %232%3F.png');
});

describe('SrcAutocomplete — open behavior', () => {
  test('click with zero matching assets → popover stays closed (no chrome flash)', async () => {
    stubAssetPaths.add('docs/handbook.pdf');

    await openPicker();

    expect(screen.getByRole('combobox').getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  test('descriptor accept filters assets before display (image accept → no mp4 in list)', async () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/clip.mp4');

    await openPicker();

    const labels = (await screen.findAllByRole('option')).map((b) => b.textContent ?? '');
    expect(labels.some((t) => t.includes('photo.png'))).toBe(true);
    expect(labels.some((t) => t.includes('clip.mp4'))).toBe(false);
  });
});

describe('SrcAutocomplete — selection contract', () => {
  test('clicking a suggestion emits onChange with leading-slash server-absolute path', async () => {
    stubAssetPaths.add('assets/photo.png');
    const onChange = vi.fn((_v: string) => {});

    await openPicker(onChange);

    await userEvent.click(await screen.findByRole('option', { name: /photo\.png/ }));

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/photo.png');
  });

  test('typing then Enter on the highlighted item emits onChange with the path', async () => {
    stubAssetPaths.add('assets/photo.png');
    stubAssetPaths.add('assets/banner.png');
    const onChange = vi.fn((_v: string) => {});
    renderWithI18n(
      <SrcAutocomplete
        id="prop-src"
        value=""
        onChange={onChange}
        accept={ALLOWED_IMAGE_MIME_TYPES}
      />,
    );

    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('/assets/banner.png');
  });
});

describe('SrcAutocomplete — keyboard handling', () => {
  test('Escape closes the popover (subsequent click reopens it)', async () => {
    stubAssetPaths.add('assets/photo.png');

    await openPicker();
    expect(await screen.findAllByRole('option')).toHaveLength(1);

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryAllByRole('option').length).toBe(0));

    await userEvent.click(screen.getByRole('combobox'));
    expect(await screen.findAllByRole('option')).toHaveLength(1);
  });

  test('Enter with no matching suggestions does NOT call onChange (no phantom selection)', async () => {
    const onChange = vi.fn((_v: string) => {});

    await openPicker(onChange);
    await userEvent.keyboard('{Enter}');
    expect(onChange).not.toHaveBeenCalled();
  });

  test('Enter with no highlighted suggestion calls onSubmit (Tab rename Enter-commits-and-closes)', async () => {
    const onSubmit = vi.fn(() => {});
    await openPicker(undefined, onSubmit);
    await userEvent.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  test('Enter with a highlighted suggestion picks the suggestion, NOT onSubmit', async () => {
    stubAssetPaths.add('assets/photo.png');
    const onChange = vi.fn((_v: string) => {});
    const onSubmit = vi.fn(() => {});
    await openPicker(onChange, onSubmit);
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith('/assets/photo.png');
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');

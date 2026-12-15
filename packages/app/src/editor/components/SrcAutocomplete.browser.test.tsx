import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core';
import { SKILL_FILE_ASSET_EXT, TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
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

test('image accept leaves out an SVG the cloud stored without an image type, as the viewer does', async () => {
  stubAssetPaths.add('assets/icon.svg');
  stubAssetPaths.add('skills/demo/logo.svg');
  stubAssetPaths.add('notes/drawing.svg');
  stubAssetPaths.add('skills/demo/logo.png');
  stubAssetClasses.set('assets/icon.svg', 'svg');
  stubAssetClasses.set('skills/demo/logo.svg', SKILL_FILE_ASSET_EXT);
  stubAssetClasses.set('notes/drawing.svg', TEXT_ASSET_CLASS);
  stubAssetClasses.set('skills/demo/logo.png', SKILL_FILE_ASSET_EXT);

  renderWithI18n(
    <SrcAutocomplete
      id="prop-src"
      value=""
      onChange={() => {}}
      accept={ALLOWED_IMAGE_MIME_TYPES}
    />,
  );

  await userEvent.click(screen.getByRole('combobox'));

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

  renderWithI18n(
    <SrcAutocomplete
      id="prop-src"
      value=""
      onChange={onChange}
      accept={ALLOWED_IMAGE_MIME_TYPES}
    />,
  );

  await userEvent.click(screen.getByRole('combobox'));
  await userEvent.click(await screen.findByRole('option', { name: /take #2\?\.png/ }));

  expect(onChange).toHaveBeenLastCalledWith('/media/take %232%3F.png');
});

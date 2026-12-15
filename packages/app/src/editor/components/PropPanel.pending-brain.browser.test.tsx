import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { act, cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { __resetFileOpsCapabilityStoreForTests } from '@/lib/file-ops-capability-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';

const pageList = pageListDouble({ assetPaths: new Set() });
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');

const descriptor: JsxComponentDescriptor = {
  name: 'Picture',
  surface: 'canonical',
  displayName: 'Picture',
  hasChildren: false,
  props: [
    {
      name: 'src',
      type: 'string',
      required: true,
      defaultValue: '',
      accept: ALLOWED_IMAGE_MIME_TYPES,
    },
  ],
  serialize: () => ({ type: 'paragraph', children: [] }),
  Component: () => null,
  reactNodePropNames: new Set(),
};

afterEach(() => {
  cleanup();
  presentPendingBrain(null);
  resetAppUpdateRequiredForTests();
  __resetFileOpsCapabilityStoreForTests();
});

test('while the Brain is being set up, a file field says uploads wait for setup and offers no upload, then offers it once setup finishes', () => {
  presentPendingBrain('brain-being-set-up');
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={() => {}} />,
  );

  const restriction = container.querySelector('[data-prop-cloud-upload-restriction]');
  expect(restriction?.textContent).toBe('Files can be uploaded when setup finishes.');
  expect(container.querySelector('[data-prop-upload-trigger]')).toBeNull();

  act(() => presentPendingBrain(null));
  expect(container.querySelector('[data-prop-cloud-upload-restriction]')).toBeNull();
  expect(container.querySelector('[data-prop-upload-trigger]')).not.toBeNull();
});

test('while the Brain is being set up, a file field stops promising uploads after setup once the app needs an update', () => {
  presentPendingBrain('brain-being-set-up');
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={() => {}} />,
  );
  const restriction = () => container.querySelector('[data-prop-cloud-upload-restriction]');
  expect(restriction()?.textContent).toBe('Files can be uploaded when setup finishes.');

  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined }));
  expect(restriction()?.textContent).toBe(
    "Files can't be uploaded on this server. Paste a URL instead.",
  );
  expect(container.querySelector('[data-prop-upload-trigger]')).toBeNull();
});

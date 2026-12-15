import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { documentIndexOf } from '@/editor/document-index';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  lifecycleCloud,
  testUploadClient,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
  createCloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';

const BRAIN_PATH = '/projects/12345678-1234-4234-8234-123456789012';
const OTHER_BRAIN_PATH = '/projects/87654321-4321-4321-8321-210987654321';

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

let previousUrl = '';
let page: Editor;

beforeEach(() => {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', `${BRAIN_PATH}#/docs/note.md`);
  setPageListCache({
    pages: new Set(['docs/note.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['docs/note.md', storedDocumentPath('docs/note.md')]]),
      true,
    ),
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  page = new Editor({ element: document.createElement('div'), extensions: sharedExtensions });
  registerEditor('docs/note.md', page);
});

afterEach(() => {
  cleanup();
  unregisterEditor('docs/note.md', page);
  if (!page.isDestroyed) page.destroy();
  __resetCloudUploadQueueForTests();
  __resetFileOpsCapabilityStoreForTests();
  __resetPageListCacheForTests();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', previousUrl);
  setBrowserBrainEntryAccess(null);
});

function renderOfflinePanel() {
  installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch);
  return renderPanel();
}

function renderPanel() {
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={() => {}} />,
  );
  const input = container.querySelector('[data-prop-upload-input]');
  const trigger = container.querySelector('[data-prop-upload-trigger]');
  if (!(input instanceof HTMLInputElement) || !(trigger instanceof HTMLElement))
    throw new Error('the prop upload control did not render');
  return { input, trigger, status: container.querySelector('[data-prop-upload-status]') };
}

function pick(input: HTMLInputElement) {
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], 'image.png', { type: 'image/png' }));
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function pickWhileOffline() {
  const { input, trigger } = renderOfflinePanel();
  pick(input);
  return trigger;
}

const waitingJobs = () => [...cloudUploadQueue().jobs().values()].map((job) => job.phase.kind);

test('a prop upload named with # fills the field with a source that still names the stored file', async () => {
  installOfflineCloudUploadQueue(lifecycleCloud({ folder: 'docs' }).fetch).goOnline();
  const onChange = vi.fn((_propName: string, _value: unknown) => {});
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={onChange} />,
  );
  const input = container.querySelector('[data-prop-upload-input]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the prop upload input did not render');
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], 'photo #1.png', { type: 'image/png' }));
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));

  await expect.poll(() => onChange.mock.calls.at(-1)).toEqual(['src', '/docs/photo %231.png']);
});

test('a prop upload made while the tab is offline says it is waiting for a connection, and the trigger ignores another click', async () => {
  const { input, trigger } = renderOfflinePanel();
  let pickerOpenings = 0;
  input.addEventListener('click', (event) => {
    pickerOpenings++;
    event.preventDefault();
  });
  pick(input);

  await expect.poll(() => trigger.textContent).toBe('Waiting to upload');
  expect(trigger.getAttribute('aria-disabled')).toBe('true');
  await userEvent.click(trigger, { force: true });
  expect(pickerOpenings).toBe(0);
  expect(waitingJobs()).toEqual(['waiting']);
});

test('the prop upload shows and announces uploading with a spinner and waiting with a clock', async ({
  onTestFinished,
}) => {
  const createSent = Promise.withResolvers<void>();
  const createAnswer = Promise.withResolvers<void>();
  onTestFinished(() => createAnswer.resolve());
  const queue = createCloudUploadQueue({
    client: testUploadClient(async () => {
      createSent.resolve();
      await createAnswer.promise;
      throw new TypeError('Failed to fetch');
    }),
    sleep: async () => undefined,
    probeIntervalMs: 60_000,
    connectivity: { isOnline: () => true, onOnline: () => () => undefined },
  });
  const { input, trigger, status } = renderPanel();
  __resetCloudUploadQueueForTests(queue);
  if (!(status instanceof HTMLElement)) throw new Error('the upload status region is not mounted');
  expect(status.getAttribute('role')).toBe('status');
  expect(status.textContent).toBe('');

  pick(input);
  await createSent.promise;

  await expect.poll(() => status.textContent).toBe('Uploading');
  expect(trigger.textContent).toBe('Uploading');
  expect(trigger.querySelector('svg.lucide-loader-circle[aria-hidden="true"]')).not.toBeNull();
  createAnswer.resolve();
  await expect.poll(() => status.textContent).toBe('Waiting to upload');
  expect(trigger.textContent).toBe('Waiting to upload');
  expect(trigger.querySelector('svg.lucide-clock[aria-hidden="true"]')).not.toBeNull();
  expect(screen.getAllByRole('status')).toContain(status);
  expect(
    screen.queryByRole('button', {
      name: /try again|retry|reveal|show in folder|open containing folder/i,
    }),
  ).toBeNull();
});

test('the prop upload trigger keeps keyboard focus while its upload waits', async () => {
  const { input, trigger } = renderOfflinePanel();
  trigger.focus();
  expect(document.activeElement).toBe(trigger);

  pick(input);

  await expect.poll(waitingJobs).toEqual(['waiting']);
  await expect.poll(() => trigger.textContent).toBe('Waiting to upload');
  expect(document.activeElement).toBe(trigger);
});

test('leaving the brain while a prop upload waits shows no error, and the button is ready again', async () => {
  const error = vi.spyOn(toast, 'show');
  const trigger = pickWhileOffline();
  await expect.poll(waitingJobs).toEqual(['waiting']);

  switchBrainScope(brainScopeFromPath(OTHER_BRAIN_PATH));

  await expect.poll(() => trigger.textContent).toBe('Upload from computer');
  expect(error).not.toHaveBeenCalled();
});

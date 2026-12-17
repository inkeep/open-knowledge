import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { FileAccessContext } from '@/cloud-web/file-access';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Audio } from './Audio';
import { BareImg } from './Image';
import { Video } from './Video';

const sharedLink =
  'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('@/cloud-web/shell-data', () => ({
  accountApiOf: () => ({ brains: { assets: { lookup } } }),
}));

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  lookup.mockReset();
  vi.restoreAllMocks();
});

test.each([
  { name: 'image', element: <BareImg src="/assets/photo.png" />, tag: 'img' },
  { name: 'video', element: <Video src="/assets/video.mp4" />, tag: 'video' },
  { name: 'audio', element: <Audio src="/assets/audio.mp3" />, tag: 'audio' },
])('Guest $name shows failed link lookup and retries successfully', async ({ element, tag }) => {
  lookup
    .mockRejectedValueOnce(new Error('Media unavailable'))
    .mockResolvedValueOnce(linkedAssetItem('assets/photo.png', sharedLink));
  const view = renderWithI18n(
    <FileAccessContext
      value={{
        kind: 'file',
        workspaceId: 'review-crew',
        brainId: 'project-id',
        documentId: 'document-id',
        documentPath: 'shared',
        docExt: '.md',
        principalId: 'guest-id',
        capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
          .capabilities,
      }}
    >
      {element}
    </FileAccessContext>,
  );
  expect((await view.findByRole('alert')).textContent).toContain("Couldn't load this media.");
  expect(view.queryByTestId('image-loading-skeleton')).toBeNull();
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  fireEvent.click(view.getByRole('button', { name: 'Retry' }));
  await waitFor(() =>
    expect(view.container.querySelector(tag)?.getAttribute('src')).toBe(sharedLink),
  );
  expect(view.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  if (tag !== 'img') expect(focus.mock.contexts).toContain(view.container.querySelector(tag));
  focus.mockRestore();
});

test.each([
  { element: <BareImg src="/assets/photo.png" />, tag: 'img' },
  { element: <Video src="/assets/video.mp4" />, tag: 'video' },
  { element: <Audio src="/assets/audio.mp3" />, tag: 'audio' },
])('Guest $tag stays mounted when a background link refresh fails', async ({ element, tag }) => {
  lookup.mockResolvedValueOnce(linkedAssetItem('assets/photo.png', sharedLink));
  const view = renderWithI18n(
    <FileAccessContext
      value={{
        kind: 'file',
        workspaceId: 'review-crew',
        brainId: 'project-id',
        documentId: 'document-id',
        documentPath: 'shared',
        docExt: '.md',
        principalId: 'guest-id',
        capabilities: documentCapabilities({ kind: 'file_share', workspaceReadOnly: false })
          .capabilities,
      }}
    >
      {element}
    </FileAccessContext>,
  );
  await waitFor(() =>
    expect(view.container.querySelector(tag)?.getAttribute('src')).toBe(sharedLink),
  );
  const loaded = view.container.querySelector(tag);
  lookup.mockRejectedValueOnce(new Error('Temporary outage'));
  await act(async () => {
    await queryClient.refetchQueries();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(view.queryByRole('alert')).toBeNull();
  expect(view.container.querySelector(tag)).toBe(loaded);
  expect(loaded?.getAttribute('src')).toBe(sharedLink);
});

import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { focusManager } from '@tanstack/react-query';
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FileAccessContext } from '@/cloud-web/file-access';
import { Button } from '@/components/ui/base-button';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { linkedAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Audio } from './Audio';
import { Video } from './Video';

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock('@/cloud-web/shell-data', () => ({
  accountApiOf: () => ({ brains: { assets: { lookup } } }),
}));

const link = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  focusManager.setFocused(false);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  focusManager.setFocused(undefined);
  lookup.mockReset();
});

test.each([
  { element: <Audio src="/assets/audio.mp3" />, tag: 'audio' },
  { element: <Video src="/assets/video.mp4" />, tag: 'video' },
])('Guest $tag only restores focus for a successful manual Retry', async ({ element, tag }) => {
  lookup.mockRejectedValue(new Error('Media unavailable'));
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
      <Button>Continue reading</Button>
    </FileAccessContext>,
  );
  await userEvent.click(await view.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
  await view.findByRole('alert');
  const outside = view.getByRole('button', { name: 'Continue reading' });
  await userEvent.click(outside);
  expect(document.activeElement).toBe(outside);
  lookup.mockResolvedValue(linkedAssetItem('assets/media', link));
  focusManager.setFocused(true);
  await waitFor(() => expect(view.container.querySelector(tag)?.getAttribute('src')).toBe(link));
  expect(document.activeElement).toBe(outside);
});

test.each([
  { element: <Audio src="/assets/audio.mp3" />, tag: 'audio' },
  { element: <Video src="/assets/video.mp4" />, tag: 'video' },
])('Guest $tag restores focus after a successful manual Retry', async ({ element, tag }) => {
  lookup
    .mockRejectedValueOnce(new Error('Media unavailable'))
    .mockResolvedValue(linkedAssetItem('assets/media', link));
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
  await userEvent.click(await view.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(view.container.querySelector(tag)?.getAttribute('src')).toBe(link));
  expect(document.activeElement).toBe(view.container.querySelector(tag));
});

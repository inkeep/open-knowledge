import { screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { syncedFolderActive } from '@/lib/synced-folder';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const SYNC_STOPS = [
  {
    change: 'folder sync is turned off',
    stop: (host: DesktopCloudHost) => host.setBound(false),
    resume: (host: DesktopCloudHost) => host.setBound(true),
  },
  {
    change: 'the sync agent stops',
    stop: (host: DesktopCloudHost) => host.setAgent('stopped'),
    resume: (host: DesktopCloudHost) => host.setAgent('running'),
  },
] as const;

function previewButtons(): (string | undefined)[] {
  return screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase());
}

async function renderSyncedPreview(assetPath: string): Promise<DesktopCloudHost> {
  const host = installDesktopCloudHost({ bound: true, agent: 'running' });
  onTestFinished(() => {
    host.uninstall();
    listBrainEntries.mockReset();
  });
  renderWithI18n(<AssetPreview assetPath={assetPath} mediaKind={null} />);
  await expect.poll(() => syncedFolderActive()).toBe(true);
  return host;
}

describe('asset preview in a Cloud Desktop window whose folder sync runs', () => {
  test.each(SYNC_STOPS)(
    'when $change, Open file turns back into Download without reopening, and back when sync runs again',
    async ({ stop, resume }) => {
      const host = await renderSyncedPreview('exports/Q3 deck.zip');
      await expect.poll(previewButtons).toEqual(['view as text', 'open file']);
      const section = screen.getByRole('region', { name: 'Q3 deck.zip' });

      stop(host);
      await expect.poll(previewButtons).toEqual(['view as text', 'download']);
      await userEvent.click(screen.getByRole('button', { name: 'Download' }));
      await expect.poll(() => host.downloads).toHaveLength(1);

      resume(host);
      await expect.poll(previewButtons).toEqual(['view as text', 'open file']);
      expect(screen.getByRole('region', { name: 'Q3 deck.zip' })).toBe(section);
      expect(host.syncedOpens).toEqual([]);
    },
  );
});

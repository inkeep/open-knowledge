import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { filesSettingsFixture } from '@/settings/root/files-settings-fixture.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AssetPreview } from './AssetPreview';

const { listBrainEntries } = vi.hoisted(() => ({
  listBrainEntries:
    vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>(),
}));
vi.mock('@/lib/brain-listing', () => ({ listBrainEntries }));

const BRAIN_ID =
  parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
  expect.unreachable('the brain id parses');

afterEach(() => {
  listBrainEntries.mockReset();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

function showLocalBrain(openAsset: (path: string) => Promise<{ readonly ok: true }>): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { windowKind: 'main', config: {}, shell: { openAsset } },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:52001',
    name: 'notes',
    folder: '/projects/notes',
  });
}

function previewButtons(): (string | undefined)[] {
  return screen.getAllByRole('button').map((button) => button.textContent?.trim().toLowerCase());
}

describe('asset preview in a desktop window showing a local brain', () => {
  test('a dot-path asset names the hidden-files toggle above the preview', async () => {
    showLocalBrain(async () => ({ ok: true }));
    const { Wrapper } = filesSettingsFixture();
    renderWithI18n(
      <Wrapper>
        <AssetPreview assetPath=".scratch/data.csv" mediaKind={null} />
      </Wrapper>,
    );
    expect(await screen.findByRole('button', { name: 'Show hidden files' })).toBeVisible();
  });

  test('offers Open file, which hands the file to the OS, and no Download it cannot save', async () => {
    const openAsset = vi.fn(async (_path: string) => ({ ok: true }) as const);
    showLocalBrain(openAsset);
    renderWithI18n(<AssetPreview assetPath="docs/report.docx" mediaKind={null} />);
    const buttons = previewButtons();

    await userEvent.click(screen.getByRole('button', { name: 'Open file' }));

    await expect.poll(() => openAsset.mock.calls).toEqual([['docs/report.docx']]);
    expect(buttons).toEqual(['view as text', 'open file']);
  });

  test('a file refused as not text points at Open file, the action its card offers', () => {
    showLocalBrain(vi.fn(async () => ({ ok: true }) as const));

    renderWithI18n(<AssetPreview assetPath="src/blob.ts" mediaKind={null} notText />);

    expect(screen.getByRole('alert').textContent).toBe(
      "blob.ts holds binary data or text in an encoding other than UTF-8, so it can't be shown as text. Use Open file below to open it in another app.",
    );
    expect(screen.getByRole('button', { name: 'Open file' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });
});

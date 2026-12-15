import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { LocalBrainFolderSection } from './LocalBrainFolderSection';

const FOLDER = '/Users/sam/OpenKnowledge/Acme/Field notes';

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

function brainId() {
  const id = parseDeviceBrainId('33333333-3333-4333-8333-333333333333');
  if (id === undefined) throw new Error('the fixture brain id was refused');
  return id;
}

test.each([
  ['darwin', 'Reveal in Finder'],
  ['win32', 'Reveal in File Explorer'],
] as const)(
  'a brain kept on this computer shows its folder as the file path, and on %s the folder button reveals it',
  async (platform, label) => {
    const showItemInFolder = vi.fn(async () => {});
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { platform, windowKind: 'main', config: {}, shell: { showItemInFolder } },
    });
    enterListedBrain({
      brain: { host: 'device', brainId: brainId() },
      server: 'http://127.0.0.1:4100',
      name: 'Field notes',
      folder: FOLDER,
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <LocalBrainFolderSection />
      </QueryClientProvider>,
    );

    const path = await screen.findByTestId('folder-sync-path');
    expect(path.getAttribute('title')).toBe(FOLDER);
    expect(screen.getByText('File path')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Stop syncing|Change folder/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: label }));
    expect(showItemInFolder).toHaveBeenCalledWith(FOLDER);
  },
);

import type {
  CloudFolderSafety,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { getCloudFolderState } from '@/lib/cloud-folder-state';
import {
  BRAIN_URL,
  FOLDER,
  renderBadge,
  showCloudBrain,
  uninstallDesktop,
} from './CloudFolderBadge.test-helper';

function safety(
  kinds: readonly string[],
  phase: CloudFolderSafety['phase'] = 'paused',
): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 3,
    phase,
    holds: kinds.map((kind) => ({ kind, since: 1, detail: {} })),
    rescanRequired: false,
  };
}

function folderState(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: FOLDER,
    phase: 'paused',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function installDesktop(seed: CloudFolderState): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: {},
      cloud: {
        getFolderState: vi.fn(async () => seed),
        onFolderState: () => () => {},
        markFolderSeen: vi.fn(async () => {}),
        assetStatusSeed: async () => [],
        localRender: async () => null,
        onAssetStatus: () => () => {},
      },
    },
  });
  showCloudBrain();
}

afterEach(() => {
  uninstallDesktop();
});

async function openBadge(): Promise<HTMLElement> {
  await userEvent.click(await screen.findByTestId('cloud-folder-badge'));
  return screen.findByTestId('cloud-folder-phase');
}

describe('the folder sync badge with safety holds', () => {
  test('the status line leads with the most important hold and counts the others, and lists none of them', async () => {
    installDesktop(
      folderState({
        safety: safety(['bulk-review-required', 'branch-mismatch', 'branch-selection-required']),
      }),
    );
    renderBadge();
    const phase = await openBadge();
    expect(phase.textContent).toBe(
      'Paused · Sync the checked-out branch instead to resume (+2 more)',
    );
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-hold')).toBeNull();
  });

  test('a single hold names itself without a count', async () => {
    installDesktop(folderState({ safety: safety(['branch-selection-required']) }));
    renderBadge();
    expect((await openBadge()).textContent).toBe(
      'Paused · Sync the checked-out branch instead to resume',
    );
  });

  test('changes to review lead with Review changes in the header and the status line, and the review is reached from settings', async () => {
    installDesktop(folderState({ safety: safety(['bulk-review-required']) }));
    renderBadge();
    expect(
      await screen.findByRole('button', { name: 'Folder sync: Review changes' }),
    ).toBeVisible();
    expect((await openBadge()).textContent).toBe('Review changes · Changes are waiting for review');
    expect(screen.queryByRole('button', { name: 'Review changes' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Folder settings' })).toBeVisible();
  });

  test('settling without holds shows nothing in the header', async () => {
    installDesktop(folderState({ phase: 'syncing', pending: 2, safety: safety([], 'settling') }));
    renderBadge();
    await vi.waitFor(() => expect(getCloudFolderState(BRAIN_URL)).not.toBeUndefined());
    await act(async () => {});
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('a missing folder is explained once, in the not-found block, with nothing else listed for it', async () => {
    installDesktop(
      folderState({ pauseReason: 'folder-missing', safety: safety(['root-missing']) }),
    );
    renderBadge();
    expect((await openBadge()).textContent).toBe('Folder not found');
    expect(screen.getByTestId('cloud-folder-not-found')).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
    const popover = screen
      .getByTestId('cloud-folder-not-found')
      .closest<HTMLElement>('[data-slot="popover-content"]');
    if (popover === null) throw new Error('the not-found block is outside the popover');
    expect(within(popover).getAllByText(/^Folder not found$|folder is missing/i)).toHaveLength(1);
  });
});

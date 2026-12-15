import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BRAIN_OPEN, type BrainOpenState, setBrainOpenState } from '@/lib/brain-open-store';
import { switchBrainScope } from '@/lib/brain-scope';
import { setFolderSync } from '@/lib/folder-sync-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FolderSyncImportNotice } from './FolderSyncImportNotice';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from './header-banner-toast.test-helper';

const CHECKING: BrainOpenState = { phase: 'checking', done: 1, total: 4 };
const ON_MAIN: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'main' }],
};
const NO_GIT: FolderSync = { kind: 'syncing', repositories: [] };

async function arrive(open: BrainOpenState, folderSync?: FolderSync): Promise<void> {
  act(() => {
    setBrainOpenState(open);
    if (folderSync !== undefined) setFolderSync(folderSync);
  });
  await settleBannerToasts();
}

const notice = () => screen.queryByTestId('folder-sync-import-notice');

function renderNotice(): void {
  renderWithI18n(
    <>
      <BannerToaster />
      <FolderSyncImportNotice />
    </>,
  );
}

async function shownNotice(): Promise<HTMLElement> {
  const shown = await screen.findByTestId('folder-sync-import-notice');
  expect(shown.dataset.type).toBe('info');
  return shown;
}

afterEach(async () => {
  await closeBannerToasts();
  setBrainOpenState(BRAIN_OPEN);
  setFolderSync(undefined);
});

test('an import that finishes on a branch says which branch the brain syncs with, once', async () => {
  renderNotice();
  await arrive(CHECKING, NO_GIT);
  expect(notice()).toBeNull();

  await arrive(BRAIN_OPEN, ON_MAIN);
  const shown = await shownNotice();
  expect(shown).toHaveTextContent('This brain syncs with branch main.');

  await userEvent.click(closeToastButton(shown));
  await waitFor(() => expect(notice()).toBeNull());

  await arrive(CHECKING);
  await arrive(BRAIN_OPEN, {
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'next', checkedOutBranch: 'next' }],
  });
  expect(notice()).toBeNull();
});

test('an import that finishes before the app hears the folder sync state shows the notice once it does', async () => {
  renderNotice();
  await arrive(CHECKING);
  await arrive(BRAIN_OPEN);
  expect(notice()).toBeNull();

  await arrive(BRAIN_OPEN, ON_MAIN);
  expect(await shownNotice()).toHaveTextContent('This brain syncs with branch main.');
});

test('a plain folder import shows no notice, even when the folder becomes a Git repository later', async () => {
  renderNotice();
  await arrive(CHECKING);
  await arrive(BRAIN_OPEN, NO_GIT);
  expect(notice()).toBeNull();

  await arrive(BRAIN_OPEN, ON_MAIN);
  expect(notice()).toBeNull();
});

test('the notice names the branch the brain syncs with now, not the one it first showed', async () => {
  renderNotice();
  await arrive(CHECKING);
  await arrive(BRAIN_OPEN, ON_MAIN);
  const shown = await shownNotice();
  expect(shown).toHaveTextContent('This brain syncs with branch main.');

  await arrive(BRAIN_OPEN, {
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
  });
  expect(screen.getByTestId('folder-sync-import-notice')).toBe(shown);
  expect(shown).toHaveTextContent('This brain syncs with branch feature.');
});

test('opening another brain ends the notice, and that brain shows none without its own import', async () => {
  renderNotice();
  await arrive(CHECKING);
  await arrive(BRAIN_OPEN, ON_MAIN);
  expect(notice()).not.toBeNull();

  act(() => switchBrainScope({ brainPath: '/p/other' }));
  await arrive(BRAIN_OPEN, {
    kind: 'syncing',
    repositories: [{ path: '', lockedBranch: 'release', checkedOutBranch: 'release' }],
  });
  await waitFor(() => expect(notice()).toBeNull());
});

test('a brain that opens without an import shows no notice', async () => {
  renderNotice();
  await arrive(BRAIN_OPEN, ON_MAIN);
  expect(notice()).toBeNull();
});

test('an import on a detached HEAD locks no branch and shows no notice', async () => {
  renderNotice();
  await arrive(CHECKING);
  await arrive(BRAIN_OPEN, {
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: null, checkedOutBranch: null }],
    pauses: [{ kind: 'detached', path: '', lockedBranch: null, checkedOutBranch: null }],
    action: null,
  });
  expect(notice()).toBeNull();

  await arrive(BRAIN_OPEN, ON_MAIN);
  expect(notice()).toBeNull();
});

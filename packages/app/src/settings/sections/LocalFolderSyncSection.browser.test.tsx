import type { LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import type { FolderSync } from '@inkeep/openknowledge-core/schemas/cc1';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { setFolderSync } from '@/lib/folder-sync-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { LocalFolderSyncSection } from './LocalFolderSyncSection';

interface SwitchAnswer {
  readonly status: number;
  readonly body: unknown;
}

const rig = vi.hoisted(() => ({
  switch: vi.fn<(input: Record<string, unknown>) => Promise<SwitchAnswer>>(),
}));

vi.mock('@/lib/local-api-client', async () => {
  const { createLocalApiClient } = await vi.importActual<
    typeof import('@inkeep/openknowledge-core/local-api')
  >('@inkeep/openknowledge-core/local-api');
  return {
    connectLocalApi: async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      createLocalApiClient({
        ...options,
        origin: 'http://127.0.0.1:4000',
        fetch: async (request: Request | string | URL, init?: RequestInit) => {
          const sent = request instanceof Request ? await request.text() : String(init?.body ?? '');
          const answer = await rig.switch(sent === '' ? {} : JSON.parse(sent));
          return Response.json(answer.body, { status: answer.status });
        },
      }),
  };
});

function switched(folderSync: FolderSync): SwitchAnswer {
  return { status: 200, body: { outcome: 'switched', folderSync } };
}

const SWITCH_REFUSAL_CODES = {
  blocked_by_git: 'FOLDER_SYNC_BLOCKED_BY_GIT',
  not_checked_out: 'FOLDER_SYNC_NOT_CHECKED_OUT',
} as const;

function refused({
  reason,
  ...data
}: { readonly reason: keyof typeof SWITCH_REFUSAL_CODES } & Record<string, unknown>): SwitchAnswer {
  return {
    status: 409,
    body: {
      defined: true,
      code: SWITCH_REFUSAL_CODES[reason],
      message: 'Folder sync did not switch to the checked-out branch; nothing changed.',
      data,
    },
  };
}

const SYNCING_MAIN: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'main' }],
};

const SYNCING_FEATURE: FolderSync = {
  kind: 'syncing',
  repositories: [{ path: '', lockedBranch: 'feature', checkedOutBranch: 'feature' }],
};

const ON_FEATURE: FolderSync = {
  kind: 'paused',
  repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
  action: 'switch',
};

function show(folderSync: FolderSync | undefined): void {
  act(() => setFolderSync(folderSync));
}

const branches = () => screen.getByTestId('local-folder-sync-branches');

function expectBranchFact(label: string, value: string) {
  const term = within(branches()).getByText(label, { selector: 'dt' });
  expect(term).toBeVisible();
  expect(term.nextElementSibling).toHaveRole('definition');
  expect(term.nextElementSibling).toHaveTextContent(value);
}

afterEach(() => {
  cleanup();
  setFolderSync(undefined);
  rig.switch.mockReset();
});

test('a folder with no Git shows no Git branches row', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  expect(screen.queryByText('Git branches')).toBeNull();
  show({ kind: 'syncing', repositories: [] });
  expect(screen.queryByText('Git branches')).toBeNull();
});

test('while syncing, the row shows the locked branch and offers nothing to switch', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show(SYNCING_MAIN);
  expect(screen.getByText('Git branches')).toBeVisible();
  expectBranchFact('Syncs from', 'main');
  expect(screen.queryByText('Checked out')).toBeNull();
  expect(screen.queryByText('Paused')).toBeNull();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(screen.queryByRole('button')).toBeNull();
});

test('a live pause updates the existing announcement region', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show(SYNCING_MAIN);
  const status = screen.getByRole('status');
  expect(status).toBeEmptyDOMElement();

  show(ON_FEATURE);

  expect(screen.getByRole('status')).toBe(status);
  expect(status).toMatchTextContent('The folder is on feature; this brain syncs from main.');
});

test('on another branch, the row shows the locked and checked-out branches and switches on confirm', async () => {
  rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
  renderWithI18n(<LocalFolderSyncSection />);
  show(ON_FEATURE);
  expectBranchFact('Syncs from', 'main');
  expectBranchFact('Checked out', 'feature');
  expect(screen.getByText('Paused')).toBeVisible();
  expect(screen.getByRole('status')).toMatchTextContent(
    'The folder is on feature; this brain syncs from main.',
  );
  expect(
    within(screen.getByRole('status')).getByRole('button', { name: 'Sync feature instead' }),
  ).toBeVisible();

  await userEvent.click(screen.getByRole('button', { name: 'Sync feature instead' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sync feature instead' }));

  await waitFor(() => expect(rig.switch).toHaveBeenCalledExactlyOnceWith({ branch: 'feature' }));
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  expect(screen.queryByText('Paused')).toBeNull();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expectBranchFact('Syncs from', 'feature');
  expect(screen.queryByText('Checked out')).toBeNull();
});

test('after the switch, focus moves to the next control in settings', async () => {
  rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
  renderWithI18n(
    <div>
      <LocalFolderSyncSection />
      <Button>Next setting</Button>
    </div>,
  );
  show(ON_FEATURE);

  await userEvent.click(screen.getByRole('button', { name: 'Sync feature instead' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sync feature instead' }));

  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Sync feature instead' })).toBeNull(),
  );
  await waitFor(() => expect(screen.getByRole('button', { name: 'Next setting' })).toHaveFocus());
});

test('a confirm step left open when the pause ends does not reopen at the next pause', async () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show(ON_FEATURE);
  await userEvent.click(screen.getByRole('button', { name: 'Sync feature instead' }));
  await screen.findByRole('alertdialog');

  show(SYNCING_MAIN);
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  show({
    ...ON_FEATURE,
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'next' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'next' }],
  });

  expect(screen.getByRole('button', { name: 'Sync next instead' })).toBeVisible();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(rig.switch).not.toHaveBeenCalled();
});

test.each(['', 'docs'])('a missing branch identifies its repository at %j', (path) => {
  renderWithI18n(<LocalFolderSyncSection />);
  show({
    kind: 'paused',
    repositories: [
      { path: '', lockedBranch: 'main', checkedOutBranch: 'main' },
      { path: 'docs', lockedBranch: 'main', checkedOutBranch: 'main' },
    ],
    pauses: [{ kind: 'ref_missing', path, lockedBranch: 'main', checkedOutBranch: 'main' }],
    action: null,
  });
  expect(screen.getByRole('status')).toHaveTextContent(
    `${path === '' ? 'The folder' : path}: main no longer exists.`,
  );
});

test('a detached HEAD shows the locked branch and the reason, with no switch', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: null }],
    pauses: [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
    action: null,
  });
  expectBranchFact('Syncs from', 'main');
  expectBranchFact('Checked out', 'None');
  expect(screen.getByText('Paused')).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent(
    'Folder sync needs a branch checked out. Check out main and sync resumes on its own.',
  );
  expect(screen.queryByRole('button')).toBeNull();
});

test('a detached checkout before a branch is recorded explains why sync is paused', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: null, checkedOutBranch: null }],
    pauses: [{ kind: 'detached', path: '', lockedBranch: null, checkedOutBranch: null }],
    action: null,
  });
  expectBranchFact('Syncs from', "Doesn't sync from a branch yet");
  expectBranchFact('Checked out', 'None');
  expect(screen.getByRole('status')).toHaveTextContent(
    'The folder has no branch checked out. Check out a branch to resume sync.',
  );
  expect(screen.queryByRole('button')).toBeNull();
});

test('an unreadable branch record can be repaired from the checked-out branch', async () => {
  rig.switch.mockResolvedValue(switched(SYNCING_FEATURE));
  renderWithI18n(<LocalFolderSyncSection />);
  show({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: null, checkedOutBranch: 'feature' }],
    pauses: [
      { kind: 'lock_unreadable', path: '', lockedBranch: null, checkedOutBranch: 'feature' },
    ],
    action: 'switch',
  });
  expect(screen.getByRole('status')).toMatchTextContent(
    "This brain's record of which branch it syncs from can't be read.",
  );
  await userEvent.click(screen.getByRole('button', { name: 'Sync from feature' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sync from feature' }));

  await waitFor(() => expect(rig.switch).toHaveBeenCalledExactlyOnceWith({ branch: 'feature' }));
  await waitFor(() => expect(screen.queryByText('Paused')).toBeNull());
  expectBranchFact('Syncs from', 'feature');
});

test('an unreadable branch record on a detached checkout asks for a branch without repair', () => {
  renderWithI18n(<LocalFolderSyncSection />);
  show({
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: null, checkedOutBranch: null }],
    pauses: [
      { kind: 'lock_unreadable', path: '', lockedBranch: null, checkedOutBranch: null },
      { kind: 'detached', path: '', lockedBranch: null, checkedOutBranch: null },
    ],
    action: null,
  });
  expect(screen.getByRole('status')).toMatchTextContent(
    "This brain's record of which branch it syncs from can't be read. Check out a branch to resume sync.",
  );
  expect(screen.queryByRole('button')).toBeNull();
});

test('a refused switch shows why under the row', async () => {
  rig.switch.mockResolvedValue(
    refused({
      reason: 'blocked_by_git',
      pauses: [{ kind: 'unreadable', path: '', lockedBranch: 'main', checkedOutBranch: null }],
      description: 'Git metadata cannot be read',
    }),
  );
  renderWithI18n(<LocalFolderSyncSection />);
  show(ON_FEATURE);

  await userEvent.click(screen.getByRole('button', { name: 'Sync feature instead' }));
  const dialog = await screen.findByRole('alertdialog');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Sync feature instead' }));

  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toBe(
      "Nothing changed. The folder has Git data that can't be read. ",
    ),
  );
});

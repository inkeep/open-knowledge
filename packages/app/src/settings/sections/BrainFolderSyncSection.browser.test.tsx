import type {
  BackgroundHostIconPlace,
  CloudFolderBindResult,
  CloudFolderBranchRequest,
  CloudFolderGitCoverage,
  CloudFolderSafety,
  CloudFolderState,
  CloudFolderSuggestion,
  CloudFolderUnbindResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetBrainSwitchForTests } from '@/cloud-web/brain-switch';
import { SwitchUploadsPrompt } from '@/cloud-web/ShellSwitchFeedback';
import {
  BRAIN_URL,
  FOLDER,
  folderState,
  installDesktop,
  openFolderSyncSettings,
  renderFolderSync,
  showCloudBrain,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { appliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { initializeBrainScope } from '@/lib/brain-scope';
import { FOLDER_ATTENTION_DELAY_MS } from '@/lib/folder-link';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { toast } from '@/lib/toast';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FOLDER_LINK_CATCH_UP_MS } from './folder-link-hold';

type FolderBridge = OkDesktopBridge['cloud'];
const SUGGESTED: CloudFolderSuggestion = { ok: true, folder: FOLDER, source: 'default' };
const CANCELLED: CloudFolderBindResult = {
  ok: false,
  reason: 'cancelled',
  message: 'No folder was chosen.',
};
const REFUSED: CloudFolderBindResult = {
  ok: false,
  reason: 'non-empty',
  message: 'Choose an empty folder, or one this brain synced with before.',
};
const RAW_FOLDER_ERROR = "EACCES: permission denied, realpath '/Volumes/Archive/Picked folder'";

afterEach(uninstallDesktop);

function mount(
  seed: CloudFolderState | null,
  configure?: (bridge: ReturnType<typeof installDesktop>, desktop: OkDesktopBridge) => void,
  cloud: Partial<FolderBridge> = {},
) {
  const bridge = installDesktop(seed);
  const desktop = window.okDesktop;
  if (desktop === undefined) throw new Error('Missing desktop test bridge');
  configure?.(bridge, desktop);
  Object.assign(desktop.cloud, {
    suggestFolder: async () => SUGGESTED,
    ...cloud,
  });
  renderFolderSync({ badge: false });
  return bridge;
}

function shownPath(): string | null {
  return screen.queryByTestId('folder-sync-path')?.getAttribute('title') ?? null;
}

const NOT_LINKED = "No folder linked. This brain isn't kept as files on this device.";

async function setup() {
  await userEvent.click(await screen.findByRole('button', { name: 'Choose folder' }));
  return within(await screen.findByRole('dialog', { name: 'Choose folder' }));
}

async function openStopSyncing() {
  const opener = await screen.findByRole('button', { name: 'Stop syncing' });
  await userEvent.click(opener);
  const dialog = await screen.findByRole('alertdialog', { name: 'Stop syncing this folder?' });
  return {
    opener,
    dialog,
    confirm: within(dialog).getByRole('button', { name: 'Stop syncing' }),
  };
}

test('a folder read that fails keeps showing loading rows until the host reports a state', async () => {
  const read = Promise.withResolvers<CloudFolderState | null>();
  const bridge = mount(null, (bridge) => bridge.getFolderState.mockReturnValue(read.promise));
  expect(await screen.findByText('Loading')).toBeInTheDocument();
  await act(async () => read.reject(new Error('background process unreachable')));
  expect(screen.getByText('Loading')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Choose folder' })).toBeNull();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
  expect(screen.getByText(NOT_LINKED)).toBeVisible();
});

test('opening Folder sync first shows setup after main accepts the brain without a folder event', async () => {
  const brain = showCloudBrain();
  mount(null, (bridge) => {
    noteAppliedReport({ kind: 'home', place: { host: 'device' } });
    bridge.getFolderState.mockImplementation(async () => {
      if (appliedWindowView() !== brain) {
        throw new Error("Folder sync actions can only access this window's brain.");
      }
      return null;
    });
  });
  expect(await screen.findByText('Loading')).toBeVisible();
  act(() => noteAppliedReport(brain));
  expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
});

test('choosing a folder shows the exact earlier folder, sends one bind for it, and the row shows it linked', async () => {
  const bridge = mount(
    null,
    (bridge) => {
      bridge.bindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: folderState() });
        return { ok: true, folder: FOLDER };
      });
    },
    {
      suggestFolder: async () => ({
        ok: true,
        folder: FOLDER,
        source: 'earlier',
        unavailableLocation: '/Volumes/Unplugged',
      }),
    },
  );
  expect(
    await screen.findByText(
      'Keep this brain as files on this device, with changes syncing both ways.',
    ),
  ).toBeVisible();
  const dialog = await setup();
  expect(await dialog.findByText(FOLDER)).toBeVisible();
  expect(dialog.getByText('This brain was linked to this folder before.')).toBeVisible();
  expect(dialog.getByText('/Volumes/Unplugged')).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(bridge.bindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, folder: FOLDER }]]);
  await expect.element(screen.getByRole('button', { name: 'Change folder' })).toBeVisible();
  expect(shownPath()).toBe(FOLDER);
  expect(screen.getByText('In sync')).toBeVisible();
  await expect.poll(() => screen.queryByRole('dialog', { name: 'Choose folder' })).toBeNull();
});

test('linking a folder leaves AI tool configuration alone', async () => {
  const integrationStatus = {
    available: true,
    editors: [
      {
        id: 'cursor',
        label: 'Cursor',
        detected: true,
        state: 'not-installed',
        configPath: '/Users/ada/.cursor/mcp.json',
        entryLocator: 'mcpServers',
      },
    ],
    path: { shellDetected: false, rcFilesToTouch: [], state: 'not-installed' },
    detectedEditorIds: ['cursor'],
  } satisfies Awaited<ReturnType<OkDesktopBridge['integrations']['status']>>;
  const status = vi.fn<OkDesktopBridge['integrations']['status']>(async () => integrationStatus);
  const setComponent = vi.fn<OkDesktopBridge['integrations']['setComponent']>(async () => ({
    ok: false,
    error: 'Config is read-only',
    status: integrationStatus,
  }));
  const bridge = mount(null, (bridge, desktop) => {
    desktop.integrations = { status, setComponent };
    bridge.bindFolder.mockImplementation(async () => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState() });
      return { ok: true, folder: FOLDER };
    });
  });
  const dialog = await setup();
  expect(await dialog.findByText(FOLDER)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(await screen.findByRole('button', { name: 'Change folder' })).toBeVisible();
  expect(bridge.bindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, folder: FOLDER }]]);
  expect(status).not.toHaveBeenCalled();
  expect(setComponent).not.toHaveBeenCalled();
});

test('cancelling setup keeps it closed when a pending folder suggestion arrives', async () => {
  const suggestion = Promise.withResolvers<CloudFolderSuggestion>();
  const suggestFolder = vi.fn<FolderBridge['suggestFolder']>(() => suggestion.promise);
  const bridge = mount(null, undefined, { suggestFolder });
  const opener = await screen.findByRole('button', { name: 'Choose folder' });
  const dialog = await setup();
  expect(dialog.getByRole('status')).toHaveTextContent('Finding a folder');
  expect(suggestFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  await act(async () => suggestion.resolve(SUGGESTED));
  expect(screen.queryByRole('dialog', { name: 'Choose folder' })).toBeNull();
  expect(opener).toHaveFocus();
  expect(bridge.bindFolder).not.toHaveBeenCalled();
});

test('a cancelled picker stays quiet and Cancel hands focus back without binding again', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(null, (bridge) => bridge.bindFolder.mockReturnValue(answer.promise));
  const opener = await screen.findByRole('button', { name: 'Choose folder' });
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  const chooser = dialog.getByRole('button', { name: 'Choose another folder' });
  await userEvent.click(chooser);
  await expect.element(chooser).toHaveAttribute('aria-busy', 'true');
  expect(bridge.bindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  await act(async () => answer.resolve(CANCELLED));
  await expect.element(chooser).toHaveAttribute('aria-busy', 'false');
  expect(dialog.queryByRole('alert')).toBeNull();
  expect(dialog.getByText(FOLDER)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  expect(bridge.bindFolder).toHaveBeenCalledTimes(1);
});

test('a native picker refusal shows the picked folder and reason, then a cancelled pick stays quiet', async () => {
  const pickedFolder = '/Volumes/Archive/Meeting notes';
  const bridge = mount(null, (bridge) => {
    bridge.bindFolder
      .mockResolvedValueOnce({
        ok: false,
        reason: 'non-empty',
        message: 'Choose an empty folder or an empty cloud brain.',
        folder: pickedFolder,
      })
      .mockResolvedValueOnce(CANCELLED);
  });
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Choose another folder' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
  );
  expect(dialog.getByText(pickedFolder)).toBeVisible();
  expect(dialog.queryByText(FOLDER)).toBeNull();
  expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull();
  const again = dialog.getAllByRole('button', { name: 'Choose another folder' });
  expect(again).toHaveLength(1);
  await userEvent.click(again[0]);
  await expect
    .poll(() => bridge.bindFolder.mock.calls)
    .toEqual([[{ projectUrl: BRAIN_URL }], [{ projectUrl: BRAIN_URL }]]);
  expect(await dialog.findByText(FOLDER)).toBeVisible();
  expect(dialog.queryByText(pickedFolder)).toBeNull();
  expect(dialog.queryByRole('alert')).toBeNull();
});

test.each([
  [
    'non-empty',
    "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
  ],
  ['inside-project', 'That folder is already part of another OpenKnowledge brain'],
  ['locked', 'Another OpenKnowledge process is using that folder'],
  ['cap', 'This brain has too many documents for a local folder'],
  ['already-bound', 'That folder is already used by another brain'],
  ['unavailable', 'Sign in first'],
  ['error', "Folder sync couldn't do that. Try again."],
] as const)(
  'a suggested folder refusal %s leaves the path and shows its reason',
  async (reason, message) => {
    const hostMessage = reason === 'error' ? RAW_FOLDER_ERROR : message;
    mount(null, (bridge) =>
      bridge.bindFolder.mockResolvedValue({ ok: false, reason, message: hostMessage }),
    );
    const dialog = await setup();
    await dialog.findByText(FOLDER);
    await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent(message);
    expect(dialog.queryByText(RAW_FOLDER_ERROR)).toBeNull();
    expect(dialog.getByText(FOLDER)).toBeVisible();
    expect(dialog.getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(dialog.getByRole('button', { name: 'Choose another folder' })).toBeVisible();
  },
);

test('a filesystem error from the picker shows translated copy without its selected path', async () => {
  mount(null, (bridge) =>
    bridge.bindFolder.mockResolvedValue({
      ok: false,
      reason: 'error',
      message: RAW_FOLDER_ERROR,
    }),
  );
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Choose another folder' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "Folder sync couldn't do that. Try again.",
  );
  expect(dialog.queryByText(/Picked folder/)).toBeNull();
  expect(dialog.queryByText(FOLDER)).toBeNull();
});

test.each([
  ['reconnect', "Couldn't reach this brain; try again once you're back online"],
  [
    'request-access',
    "This account can't open this brain; ask a workspace administrator for access",
  ],
  [
    'project-missing',
    "This brain couldn't be found; it may have been deleted, or this account can't see it",
  ],
  ['update', 'Update OpenKnowledge to sync this brain to a local folder'],
  ['retry', "Couldn't check this brain; try again in a moment"],
  [
    'choose-folder',
    "This folder's sync records can't be used, so nothing was uploaded. Choose a new, empty folder to get the cloud copy.",
  ],
] as const)('folder refusal advice %s uses the existing remedy', async (advice, message) => {
  mount(null, (bridge) => {
    bridge.bindFolder.mockResolvedValue({
      ok: false,
      reason: 'error',
      message: 'remote text',
      advice,
    });
  });
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(message);
  expect(dialog.queryByText('remote text')).toBeNull();
});

describe('sync records that cannot be used', () => {
  const BACKUP =
    '/Users/ada/.openknowledge-cloud/backups/11111111-1111-4111-8111-111111111111/2026-12-14T15-00-00.000Z';
  const refused = (pauseReason: 'sync-state-outdated' | 'sync-state-damaged') =>
    folderState({
      phase: 'paused',
      pauseReason,
      syncStateBackup: BACKUP,
      restartable: false,
      automaticRecovery: 'unknown',
    });

  const BODY =
    "Your files here haven't changed. Download the cloud copy into a new, empty folder, then copy over any changes that are missing.";

  test.each([
    ['sync-state-outdated', 'This folder needs a fresh copy from the cloud'],
    ['sync-state-damaged', "This folder's sync records are damaged"],
  ] as const)(
    '%s says what happened and offers one button that chooses the new folder',
    async (pauseReason, title) => {
      mount(refused(pauseReason));

      const notice = within(await screen.findByRole('alert'));
      expect(notice.getByText(title)).toBeVisible();
      expect(notice.getByText(BODY)).toBeVisible();
      expect(notice.getAllByRole('button').map((button) => button.textContent)).toEqual([
        'Choose new folder',
      ]);
      expect(
        notice.getByRole('link', { name: 'How to compare folders' }).getAttribute('href'),
      ).toBe('https://openknowledge.com/docs/app/folder-sync#get-a-fresh-copy-from-the-cloud');
      expect(notice.getByText(BACKUP)).toBeVisible();
      expect(screen.getByTestId('folder-sync-status').textContent).toBe('Paused');
      expect(screen.queryByRole('button', { name: 'Change folder' })).toBeNull();
      expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Remove from this device' })).toBeNull();
    },
  );

  test('Choose new folder links the new folder and the notice goes away', async () => {
    const next = '/Users/ada/Documents/Fresh copy';
    const bridge = mount(refused('sync-state-outdated'), (bridge) =>
      bridge.changeFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ folder: next }) });
        return { ok: true, folder: next };
      }),
    );
    await screen.findByText('This folder needs a fresh copy from the cloud');

    await userEvent.click(screen.getByRole('button', { name: 'Choose new folder' }));

    expect(bridge.changeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
    await expect.poll(shownPath).toBe(next);
    expect(screen.queryByText('This folder needs a fresh copy from the cloud')).toBeNull();
  });

  test('a refused choice is explained in the notice, under its button', async () => {
    const refusal =
      "This folder's sync records can't be used, so nothing was uploaded. Choose a new, empty folder to get the cloud copy.";
    mount(refused('sync-state-damaged'), (bridge) =>
      bridge.changeFolder.mockResolvedValue({
        ok: false,
        reason: 'error',
        message: refusal,
        advice: 'choose-folder',
      }),
    );
    const notice = within(await screen.findByTestId('cloud-folder-records-notice'));

    await userEvent.click(notice.getByRole('button', { name: 'Choose new folder' }));

    expect(await notice.findByText(refusal)).toBeVisible();
  });

  test('Stop syncing says a new, empty folder is needed to sync again', async () => {
    mount(refused('sync-state-damaged'));

    const { dialog } = await openStopSyncing();

    expect(dialog.textContent).toContain('To sync it again, choose a new, empty folder.');
    expect(dialog.textContent).not.toContain('choose this folder again');
  });
});

test('a creation refusal keeps the path and retries the same suggested folder', async () => {
  const bridge = mount(null, (bridge) =>
    bridge.bindFolder.mockResolvedValue({
      ok: false,
      reason: 'error',
      message: '',
    }),
  );
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "Folder sync couldn't do that. Try again.",
  );
  expect(dialog.getByText(FOLDER)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  await expect
    .poll(() => bridge.bindFolder.mock.calls)
    .toEqual([
      [{ projectUrl: BRAIN_URL, folder: FOLDER }],
      [{ projectUrl: BRAIN_URL, folder: FOLDER }],
    ]);
});

test('the folder lookup can be retried and keeps the picker available after a rejected read', async () => {
  const lookup = Promise.withResolvers<CloudFolderSuggestion>();
  const suggestFolder = vi
    .fn(() => lookup.promise)
    .mockResolvedValueOnce({ ok: false, reason: 'lookup' });
  mount(null, undefined, { suggestFolder });
  const dialog = await setup();
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "Couldn't find a folder. Try again or choose another folder.",
  );
  expect(dialog.getByRole('button', { name: 'Choose another folder' })).toBeEnabled();
  await userEvent.click(dialog.getByRole('button', { name: 'Try again' }));
  expect(await dialog.findByRole('status')).toHaveTextContent('Finding a folder');
  expect(dialog.getByRole('button', { name: 'Use this folder' })).toBeDisabled();
  await act(async () => lookup.reject(new Error('unavailable')));
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    "Couldn't find a folder. Try again or choose another folder.",
  );
});

function safety(kinds: readonly string[] = []): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation: 4,
    phase: kinds.length ? 'paused' : 'ready',
    holds: kinds.map((kind) => ({ kind, since: 1, detail: {} })),
    rescanRequired: false,
  };
}

function missing(kinds: readonly string[] = ['root-missing']): CloudFolderState {
  return folderState({ phase: 'paused', safety: safety(kinds) });
}

const _OLDER_FOLDER = '/Users/ada/Documents/Old notes';
const ELSEWHERE = '/Users/ada/Elsewhere';

test('a brain with no folder shows one Folder row with Choose folder and one sentence, and nothing about an earlier folder', async () => {
  mount(null);
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  expect(screen.getAllByText('Folder', { exact: true })).toHaveLength(1);
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Choose folder',
  ]);
  expect(screen.queryByRole('button', { name: 'Link again' })).toBeNull();
  expect(screen.queryByText(/Last linked/)).toBeNull();
  expect(screen.queryByText(/Folder sync off|Turn back on/)).toBeNull();
});

test('a linked folder shows its file path with an open folder button, one status line, Change folder, and Stop syncing in a row of its own', async () => {
  mount(folderState({ safety: safety() }));
  const path = await screen.findByTestId('folder-sync-path');
  expect(path.getAttribute('title')).toBe(FOLDER);
  expect(path.textContent).toBe(FOLDER);
  expect(screen.getByText('File path')).toBeVisible();
  expect(screen.getByText('In sync')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Open folder' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Change folder' })).toBeVisible();
  const stop = screen.getByRole('button', { name: 'Stop syncing' });
  expect(stop).toBeVisible();
  expect(stop.closest('div')?.textContent).not.toContain('Change folder');
  expect(screen.queryByRole('button', { name: 'Unlink' })).toBeNull();
  expect(screen.queryByRole('button', { name: /copy/i })).toBeNull();
  expect(screen.getAllByText('Folder', { exact: true })).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(
    screen.queryByText(/^(On|Off)\b|turn(ed)? (it )?(back )?(on|off)|folder sync (is )?(on|off)/i),
  ).toBeNull();
  expect(screen.queryByText(/Change folder moves syncing/)).toBeNull();
});

test('work in progress changes only the status line, never the layout, and raises no alert', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  const label = await screen.findByText('Folder', { exact: true });
  const change = screen.getByRole('button', { name: 'Change folder' });
  const remove = screen.getByRole('button', { name: 'Remove from this device' });
  const place = () => [
    label.getBoundingClientRect().top,
    change.getBoundingClientRect().top,
    remove.getBoundingClientRect().top,
  ];
  const settled = place();
  expect(screen.getByText('In sync')).toBeVisible();
  const steps: readonly [CloudFolderState, string][] = [
    [
      folderState({
        phase: 'syncing',
        pending: 2,
        safety: {
          ...safety(),
          phase: 'settling',
          settling: {
            phase: 'settling',
            generation: 2,
            outboundOpen: false,
            waitingSinceMs: 1,
            activePath: 'notes/busy.md',
            pendingRelevance: 1,
            rescanRequired: false,
            hintCount: 1,
          },
        },
      }),
      'Waiting for changes to finish · Still changing: notes/busy.md',
    ],
    [folderState({ safety: { ...safety(), phase: 'checking' } }), 'Checking the folder'],
    [
      folderState({
        phase: 'paused',
        safety: {
          ...safety(),
          phase: 'paused',
          holds: [
            { kind: 'access-unavailable', since: 1, detail: { cause: 'folder-sync-unregistered' } },
          ],
        },
      }),
      'Connecting',
    ],
    [folderState({ safety: safety() }), 'In sync'],
  ];
  for (const [state, line] of steps) {
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state }));
    expect(await screen.findByText(line)).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(place()).toEqual(settled);
  }
  expect(screen.queryByText(/Waiting for local changes|All uploads for this folder/)).toBeNull();
});

test.each([
  [
    'non-empty',
    undefined,
    "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
  ],
  [
    'unsafe-location',
    'home-directory',
    "That's your home folder. Choose a folder inside it instead.",
  ],
  [
    'unsafe-location',
    'volume-root',
    "That's the top of a mounted disk, disk image or network share. Choose a folder inside it instead.",
  ],
] as const)(
  'Change folder refused as %s %s says what to choose instead, under the control',
  async (reason, unsafeLocation, message) => {
    const bridge = mount(folderState({ safety: safety() }), (bridge) =>
      bridge.changeFolder.mockResolvedValue({
        ok: false,
        reason,
        message: RAW_FOLDER_ERROR,
        ...(unsafeLocation === undefined ? {} : { unsafeLocation }),
      }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Change folder' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(RAW_FOLDER_ERROR)).toBeNull();
    expect(shownPath()).toBe(FOLDER);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(bridge.changeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  },
);

test('a Change folder refusal goes away once the folder changes', async () => {
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockResolvedValueOnce(REFUSED).mockImplementationOnce(async () => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ folder: ELSEWHERE, safety: safety() }),
      });
      return { ok: true, folder: ELSEWHERE };
    }),
  );
  const change = await screen.findByRole('button', { name: 'Change folder' });
  await userEvent.click(change);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
  );
  await userEvent.click(change);
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(bridge.changeFolder.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL }],
    [{ projectUrl: BRAIN_URL }],
  ]);
});

test('Stop syncing confirms first, names the folder and the brain, and Escape returns focus to Stop syncing', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(folderState({ safety: safety() }), undefined, { removeFolder });
  const { opener, dialog } = await openStopSyncing();
  expect(dialog.textContent).toContain(
    `${FOLDER} stops syncing and keeps its files. Field notes stays in the cloud, and you can choose this folder again later.`,
  );
  expect(dialog.textContent).not.toMatch(/haven't synced/);
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(opener).toHaveFocus();
  expect(bridge.unbindFolder).not.toHaveBeenCalled();
  expect(removeFolder).not.toHaveBeenCalled();
});

test('a confirmed Stop syncing sends one call, even offline, keeps the folder, names it once, and leaves only Choose folder', async () => {
  const online = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(online));
  const unlinked = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    unlinked.mockRestore();
    toast.clearAll();
  });
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(
    folderState(),
    (bridge) =>
      bridge.unbindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    { removeFolder },
  );
  onlineManager.setOnline(false);
  const { dialog, confirm } = await openStopSyncing();
  expect(dialog.textContent).toContain(
    "Changes that haven't synced yet stay in the folder and sync when you choose it again.",
  );
  await userEvent.dblClick(confirm);
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(screen.getByText(NOT_LINKED)).toBeVisible();
  expect(screen.queryByText(/Last linked/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Link again' })).toBeNull();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).not.toHaveBeenCalled();
  expect(
    unlinked.mock.calls.map(([notice]) => ({
      ...notice,
      title: renderedMessageText(notice.title),
    })),
  ).toEqual([{ title: `Stopped syncing ⁦${FOLDER}⁩`, tone: 'success' }]);
});

test.each([
  [
    'stop-refused',
    "Couldn't stop syncing this folder because OpenKnowledge can't save some edits yet. Keep OpenKnowledge open and try again.",
  ],
  ['signed-out', 'Sign in to this brain to stop syncing its folder.'],
  ['error', "Couldn't stop syncing this folder. Try again."],
] as const)('a %s Stop syncing keeps the dialog open and says why', async (reason, message) => {
  const answer = Promise.withResolvers<{ ok: false; reason: typeof reason; message: string }>();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  mount(folderState(), (bridge) => bridge.unbindFolder.mockReturnValue(answer.promise));
  const { confirm, dialog } = await openStopSyncing();
  await userEvent.click(confirm);
  await expect
    .element(await within(dialog).findByRole('button', { name: 'Stopping' }))
    .toHaveAttribute('aria-busy', 'true');
  await act(async () =>
    answer.resolve({ ok: false, reason, message: 'internal recovery failure' }),
  );
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
  expect(dialog.textContent).not.toContain('internal recovery failure');
  expect(screen.getByRole('alertdialog', { name: 'Stop syncing this folder?' })).toBe(dialog);
  expect(within(dialog).getByText(FOLDER)).toBeVisible();
  expect(shownPath()).toBe(FOLDER);
});

test('a refused Stop syncing is not shown again when the dialog opens again', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  mount(folderState(), (bridge) =>
    bridge.unbindFolder.mockResolvedValueOnce({ ok: false, reason: 'error', message: 'raw' }),
  );
  const first = await openStopSyncing();
  await userEvent.click(first.confirm);
  expect(await within(first.dialog).findByRole('alert')).toBeVisible();
  await userEvent.click(within(first.dialog).getByRole('button', { name: 'Cancel' }));
  await expect.element(first.opener).toHaveFocus();
  const second = await openStopSyncing();
  expect(within(second.dialog).queryByRole('alert')).toBeNull();
});

test('a missing folder keeps its path, says what was last known, offers Check again and one Locate folder, and Stop syncing in its own row', async () => {
  mount(missing(), undefined, {
    folderGitCoverage: async () => ({ ok: true, status: safety(), coverage: GIT }),
  });
  const notice = within(await screen.findByRole('group', { name: 'Folder not found' }));
  expect(notice.getByRole('alert')).toHaveTextContent(
    "Folder not foundWhen OpenKnowledge last looked, this brain's folder wasn't at this location. It may have been moved, renamed or deleted, its drive may not be connected, or a different folder may be there now. Nothing syncs, and nothing is deleted in the cloud.",
  );
  expect(
    notice.getByText(
      "Check again looks now: if the folder is back, syncing resumes, and if a different folder is there you're asked before it's used. If the folder moved on the same drive, choose Locate folder and pick it, or pick an empty folder to download this brain into.",
    ),
  ).toBeVisible();
  expect(notice.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Check again',
    'Locate folder',
  ]);
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Choose a different folder' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open folder' })).toBeNull();
  expect(shownPath()).toBe(FOLDER);
  expect(screen.queryByText('In sync')).toBeNull();
  expect(screen.queryByRole('button', { name: /branches/ })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
});

test('Locate folder opens the ordinary picker, and a refused folder changes nothing', async () => {
  const bridge = mount(missing(), (bridge) => bridge.changeFolder.mockResolvedValue(REFUSED));
  await userEvent.click(await screen.findByRole('button', { name: 'Locate folder' }));
  expect(
    await screen.findByText(
      "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
    ),
  ).toBeVisible();
  expect(screen.getByText('Folder not found')).toBeVisible();
  expect(shownPath()).toBe(FOLDER);
  expect(bridge.changeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
});

test('Locate folder that finds the folder again links it where it is now', async () => {
  const moved = '/Volumes/Work SSD/Field notes';
  const bridge = mount(missing(), (bridge) =>
    bridge.changeFolder.mockImplementation(async () => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ folder: moved, safety: safety() }),
      });
      return { ok: true, folder: moved };
    }),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Locate folder' }));
  await expect.poll(shownPath).toBe(moved);
  expect(screen.queryByText('Folder not found')).toBeNull();
  await expect.element(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();
  expect(bridge.changeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
});

test('Locate folder can take an empty folder instead, after a refusal', async () => {
  const bridge = mount(missing(), (bridge) =>
    bridge.changeFolder.mockResolvedValueOnce(REFUSED).mockImplementationOnce(async () => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ folder: ELSEWHERE }) });
      return { ok: true, folder: ELSEWHERE };
    }),
  );
  const locate = await screen.findByRole('button', { name: 'Locate folder' });
  await userEvent.click(locate);
  expect(
    await screen.findByText(
      "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
    ),
  ).toBeVisible();
  await userEvent.click(locate);
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(bridge.changeFolder.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL }],
    [{ projectUrl: BRAIN_URL }],
  ]);
});

test('Check again reconnects the folder with the shown binding', async () => {
  const reconnectFolder = vi.fn<FolderBridge['reconnectFolder']>();
  const bridge = mount(missing(), undefined, { reconnectFolder });
  reconnectFolder.mockImplementation(async () => {
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) });
    return { ok: true, status: safety() };
  });
  await userEvent.click(await screen.findByRole('button', { name: 'Check again' }));
  expect(await screen.findByText('In sync')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  await expect.element(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();
  expect(reconnectFolder.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL, bindingId: 'binding-1', generation: 4 }],
  ]);
});

test('Check again on a folder still missing says so in place', async () => {
  const reconnectFolder = vi.fn<FolderBridge['reconnectFolder']>(async () => ({
    ok: false,
    reason: 'root-missing',
    message: 'the folder is missing',
    status: safety(['root-missing']),
  }));
  mount(missing(), undefined, { reconnectFolder });
  await userEvent.click(await screen.findByRole('button', { name: 'Check again' }));
  expect(
    await screen.findByText(
      "The folder still isn't at this location. Choose Locate folder to pick it where it is now.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('a stale Check again says so and reads the current folder status', async () => {
  const reconnectFolder = vi.fn<FolderBridge['reconnectFolder']>(async () => ({
    ok: false,
    reason: 'stale',
    message: 'the folder sync state changed since it was shown',
    status: null,
  }));
  const folderSafetyStatus = vi.fn<FolderBridge['folderSafetyStatus']>(async () => ({
    ok: true,
    status: safety(['root-missing']),
  }));
  mount(missing(), undefined, { reconnectFolder, folderSafetyStatus });
  await userEvent.click(await screen.findByRole('button', { name: 'Check again' }));
  expect(await screen.findByText(/Folder sync changed since this was shown/)).toBeVisible();
  expect(folderSafetyStatus.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
});

test('Check again that finds a different folder leads to Use this folder, and Cancel returns to Check again', async () => {
  const reconnectFolder = vi.fn<FolderBridge['reconnectFolder']>(async () => ({
    ok: false,
    reason: 'identity-changed',
    message: 'the folder at this path is a different folder',
    status: safety(['root-missing']),
  }));
  const confirmFolderReplacement = vi.fn<FolderBridge['confirmFolderReplacement']>();
  mount(missing(), undefined, { reconnectFolder, confirmFolderReplacement });
  const check = await screen.findByRole('button', { name: 'Check again' });
  await userEvent.click(check);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Use this folder instead?' }),
  );
  expect(dialog.getByText(/isn't the one this brain was linked to/)).toBeVisible();
  expect(dialog.getByText(/doesn't approve deleting anything in the cloud/)).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(check).toHaveFocus();
  expect(confirmFolderReplacement).not.toHaveBeenCalled();
});

test('a replaced folder offers Use this folder, which replaces it with the shown binding', async () => {
  const confirmFolderReplacement = vi.fn<FolderBridge['confirmFolderReplacement']>();
  const bridge = mount(missing(['root-replaced']), undefined, { confirmFolderReplacement });
  confirmFolderReplacement.mockImplementation(async () => {
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) });
    return { ok: true, status: safety() };
  });
  const notice = within(await screen.findByRole('group', { name: 'Folder was replaced' }));
  expect(notice.getByRole('alert')).toHaveTextContent(
    'Folder was replacedWhen OpenKnowledge last looked, a different folder was at this location. Nothing syncs, and nothing is deleted in the cloud, until you choose what to do.',
  );
  expect(
    notice.getByText(
      "To keep the original folder, choose Locate folder and pick it, or pick an empty folder to download this brain into. To sync the folder that's there now instead, choose Use this folder; you confirm before anything changes.",
    ),
  ).toBeVisible();
  expect(notice.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Use this folder',
    'Locate folder',
  ]);
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
  const use = notice.getByRole('button', { name: 'Use this folder' });
  await userEvent.click(use);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Use this folder instead?' }),
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(use).toHaveFocus();
  await userEvent.click(use);
  await userEvent.click(
    within(await screen.findByRole('alertdialog', { name: 'Use this folder instead?' })).getByRole(
      'button',
      { name: 'Use this folder' },
    ),
  );
  expect(await screen.findByText('In sync')).toBeVisible();
  expect(confirmFolderReplacement.mock.calls).toEqual([
    [{ projectUrl: BRAIN_URL, bindingId: 'binding-1', generation: 4 }],
  ]);
});

test('Stop syncing from a missing folder stops it and removes nothing', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  const bridge = mount(
    missing(),
    (bridge) =>
      bridge.unbindFolder.mockImplementation(async () => {
        bridge.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    { removeFolder },
  );
  const { confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).not.toHaveBeenCalled();
});

test('another reason sync is paused shows above the row with its own action, beside the missing folder', async () => {
  mount(missing(['root-missing', 'branch-mismatch']));
  await screen.findByText('Folder not found');
  const alerts = screen.getAllByRole('alert');
  expect(alerts).toHaveLength(2);
  expect(within(alerts[0]).getByText(/Sync is paused because 1 repository/)).toBeVisible();
  expect(within(alerts[0]).queryByText('Folder not found')).toBeNull();
  expect(
    within(alerts[0]).getByRole('button', { name: 'Sync from the checked-out branches' }),
  ).toBeVisible();
  expect(screen.getAllByText('Folder not found')).toHaveLength(1);
});

async function findSyncedBranch(branch: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Git repositories in this folder' });
  const row = within(list).getByTestId('settings-cloud-folder-branch-repository');
  await expect
    .poll(() => within(row).getByTestId('settings-cloud-folder-branch-name').textContent)
    .toBe(branch);
  expect(row).toBeVisible();
  expect(within(row).getByText('This folder')).toBeVisible();
  expect(within(row).getByTestId('settings-cloud-folder-branch-path').textContent).toBe(FOLDER);
  return row;
}

const GIT: CloudFolderGitCoverage = {
  coverageRevision: 'rev-1',
  policyRevision: 2,
  policyState: 'confirmed',
  confirmable: true,
  eligibility: 'eligible',
  associations: [],
  blockers: [],
  repositories: [
    {
      coverageRoot: '',
      relation: 'root',
      layout: 'main',
      worktreeRoot: FOLDER,
      head: { kind: 'branch', ref: 'refs/heads/docs', resolved: true },
      suggestedRef: 'refs/heads/docs',
      chosenRef: 'refs/heads/docs',
      selectableRefs: ['refs/heads/docs'],
      omittedRefs: 0,
    },
  ],
};

test('opening Folder sync first shows branch coverage after main accepts the brain', async () => {
  const brain = showCloudBrain();
  mount(
    folderState(),
    (bridge) => {
      noteAppliedReport({ kind: 'home', place: { host: 'device' } });
      bridge.getFolderState.mockImplementation(async () => {
        if (appliedWindowView() !== brain) {
          throw new Error("Folder sync actions can only access this window's brain.");
        }
        return folderState();
      });
    },
    {
      folderGitCoverage: async () => {
        if (appliedWindowView() !== brain) {
          throw new Error("Folder sync actions can only access this window's brain.");
        }
        return { ok: true, status: safety(), coverage: GIT };
      },
    },
  );
  expect(await screen.findByText('Loading')).toBeVisible();
  act(() => noteAppliedReport(brain));
  await findSyncedBranch('docs');
  expect(screen.queryByRole('button', { name: /instead/ })).toBeNull();
});

test('a Git folder lists the branch it syncs from and opens the switch dialog once paused', async () => {
  mount(folderState({ safety: safety() }), undefined, {
    folderGitCoverage: async () => ({
      ok: true,
      status: safety(),
      coverage: { ...GIT, eligibility: 'held' },
    }),
  });
  await findSyncedBranch('docs');
  await userEvent.click(screen.getByRole('button', { name: 'Sync docs instead' }));
  expect(await screen.findByTestId('cloud-folder-branch-dialog')).toBeVisible();
});

test('a coverage re-read that fails after the branch holds change keeps the Git branches row', async () => {
  let rereadFails = false;
  const folderGitCoverage = vi.fn<FolderBridge['folderGitCoverage']>(async () => {
    if (rereadFails) throw new Error('background process busy');
    return { ok: true, status: safety(), coverage: GIT };
  });
  const bridge = mount(folderState({ safety: safety() }), undefined, { folderGitCoverage });
  await findSyncedBranch('docs');
  rereadFails = true;
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ phase: 'paused', safety: safety(['branch-mismatch']) }),
    }),
  );
  await expect.poll(() => folderGitCoverage.mock.calls.length).toBe(2);
  await act(async () => {});
  await findSyncedBranch('docs');
  expect(
    screen.getAllByRole('button', { name: /branch|instead/ }).map((b) => b.textContent),
  ).toEqual(['Sync from the checked-out branches']);
});

test('a folder paused by its Git branch offers the branch action once, and the row offers it again after', async () => {
  let status = safety(['branch-mismatch']);
  const bridge = mount(folderState({ phase: 'paused', safety: status }), undefined, {
    folderGitCoverage: async () => ({
      ok: true,
      status,
      coverage: { ...GIT, eligibility: 'held' },
    }),
  });
  await findSyncedBranch('docs');
  const notice = within(screen.getByRole('alert'));
  expect(notice.getByRole('button', { name: 'Sync from the checked-out branches' })).toBeVisible();
  expect(screen.getAllByRole('button', { name: /branch|instead/ })).toHaveLength(1);
  status = { ...safety(), generation: 5 };
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: status }) }));
  expect(await screen.findByRole('button', { name: 'Sync docs instead' })).toBeVisible();
  expect(screen.getAllByRole('button', { name: /branch|instead/ })).toHaveLength(1);
});

test('the Git branches row updates after switching to the checked-out branch from the safety notice', async () => {
  const initialSafety = safety(['branch-selection-required']);
  let status = initialSafety;
  let coverage: CloudFolderGitCoverage = {
    ...GIT,
    policyState: 'none',
    repositories: GIT.repositories.map((repository) => ({ ...repository, chosenRef: null })),
  };
  mount(folderState({ phase: 'paused', safety: initialSafety }), undefined, {
    folderGitCoverage: async () => ({ ok: true, status, coverage }),
    confirmFolderBranches: async () => {
      status = { ...safety(), generation: initialSafety.generation + 1 };
      coverage = GIT;
      return { ok: true, status, policyRevision: GIT.policyRevision };
    },
  });
  expect(await screen.findByText("Doesn't sync from a branch yet")).toBeVisible();
  const notice = within(screen.getByRole('alert'));
  await userEvent.click(notice.getByRole('button', { name: 'Sync from the checked-out branches' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Sync docs instead?' }));
  await userEvent.click(await dialog.findByRole('button', { name: 'Sync docs instead' }));
  await findSyncedBranch('docs');
});

test('switching to the checked-out branch from the row shows the newly locked branch', async () => {
  let coverage: CloudFolderGitCoverage = {
    ...GIT,
    eligibility: 'held',
    repositories: GIT.repositories.map((repository) => ({
      ...repository,
      head: { kind: 'branch', ref: 'refs/heads/main', resolved: true },
      suggestedRef: 'refs/heads/main',
      selectableRefs: ['refs/heads/main'],
    })),
  };
  const confirmFolderBranches = vi.fn<FolderBridge['confirmFolderBranches']>(
    async ({ selections }) => {
      coverage = {
        ...coverage,
        eligibility: 'eligible',
        repositories: coverage.repositories.map((repository) => ({
          ...repository,
          chosenRef:
            selections.find(({ coverageRoot }) => coverageRoot === repository.coverageRoot)
              ?.branchRef ?? repository.chosenRef,
        })),
      };
      return { ok: true, status: safety(), policyRevision: GIT.policyRevision + 1 };
    },
  );
  mount(folderState({ safety: safety() }), undefined, {
    folderGitCoverage: async () => ({ ok: true, status: safety(), coverage }),
    confirmFolderBranches,
  });
  await findSyncedBranch('docs');
  await userEvent.click(screen.getByRole('button', { name: 'Sync main instead' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Sync main instead?' }));
  expect(dialog.getByText('Syncs from', { exact: false })).toBeVisible();
  await userEvent.click(dialog.getByRole('button', { name: 'Sync main instead' }));
  await findSyncedBranch('main');
  expect(confirmFolderBranches.mock.calls[0]?.[0].selections).toEqual([
    { coverageRoot: '', branchRef: 'refs/heads/main' },
  ]);
});

test('a plain folder has no Git branch controls', async () => {
  const folderGitCoverage = vi.fn<FolderBridge['folderGitCoverage']>(async () => ({
    ok: true,
    status: safety(),
    coverage: { ...GIT, policyState: 'none', repositories: [] },
  }));
  mount(folderState(), undefined, { folderGitCoverage });
  await screen.findByRole('button', { name: 'Change folder' });
  await expect.poll(() => folderGitCoverage.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(screen.queryByRole('button', { name: /branches/ })).toBeNull();
});

test('setup can answer the Git branch question while the folder operation is pending', async () => {
  const listeners = new Set<(request: CloudFolderBranchRequest) => void>();
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const answerFolderBranchRequest = vi.fn<FolderBridge['answerFolderBranchRequest']>(async () => {
    answer.resolve({ ok: true, folder: FOLDER });
  });
  mount(
    null,
    (bridge) => {
      bridge.bindFolder.mockImplementation(() => {
        for (const handler of listeners)
          handler({
            projectUrl: BRAIN_URL,
            projectName: 'Field notes',
            requestId: 'branches',
            folder: FOLDER,
            proposal: GIT,
          });
        return answer.promise;
      });
    },
    {
      onFolderBranchRequest: (handler) => {
        listeners.add(handler);
        return () => {
          listeners.delete(handler);
        };
      },
      answerFolderBranchRequest,
    },
  );
  const dialog = await setup();
  await dialog.findByText(FOLDER);
  await userEvent.click(dialog.getByRole('button', { name: 'Use this folder' }));
  const branches = within(await screen.findByRole('dialog', { name: 'Sync these branches' }));
  await userEvent.click(branches.getByRole('button', { name: 'Sync these branches' }));
  await expect
    .poll(() => answerFolderBranchRequest.mock.calls)
    .toEqual([
      [{ requestId: 'branches', selections: [{ coverageRoot: '', branchRef: 'refs/heads/docs' }] }],
    ]);
});

test('cancelling removal of the named folder returns focus without removing it', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>();
  mount(folderState({ safety: safety() }), undefined, { removeFolder });
  const opener = await screen.findByRole('button', { name: 'Remove from this device' });
  await userEvent.click(opener);
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'Remove Field notes from this device?' }),
  );
  expect(dialog.getByText(FOLDER)).toBeVisible();
  expect(dialog.queryByText(/changes that have not synced/)).toBeNull();
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await expect.element(opener).toHaveFocus();
  expect(removeFolder).not.toHaveBeenCalled();
});

test('a confirmed offline removal stays pending through stopping and announces the move once', async () => {
  const answer = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(() => answer.promise);
  const notice = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    notice.mockRestore();
    toast.clearAll();
  });
  const bridge = mount(folderState(), undefined, { removeFolder });
  const prior = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(prior));
  onlineManager.setOnline(false);
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  const confirm = dialog.getByRole('button', { name: 'Remove from this device' });
  await userEvent.dblClick(confirm);
  await expect.element(confirm).toHaveAttribute('aria-busy', 'true');
  expect(removeFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL, confirmedFolder: FOLDER }]]);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(dialog.getByRole('button', { name: 'Cancel' })).toHaveAttribute('aria-disabled', 'true');
  expect(notice).not.toHaveBeenCalled();
  await act(async () => answer.resolve({ ok: true }));
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(
    notice.mock.calls.map(([shown]) => ({ ...shown, title: renderedMessageText(shown.title) })),
  ).toEqual([
    { title: `\u2066${FOLDER}\u2069 moved to the Trash and stopped syncing.`, tone: 'success' },
  ]);
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
});

test.each(['root-missing', 'root-replaced'])(
  'the final Danger zone follows the %s hold even in an error phase',
  async (kind) => {
    const bridge = mount(folderState());
    const danger = await screen.findByRole('region', { name: 'Danger zone' });
    expect(within(danger).getByRole('button', { name: 'Remove from this device' })).toBeVisible();
    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'error', safety: safety([kind]) }),
      }),
    );
    await screen.findByText(kind === 'root-missing' ? 'Folder not found' : 'Folder was replaced');
    expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
  },
);

test('an open confirmation follows pending changes and then a settled sync report', async () => {
  const bridge = mount(folderState());
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const popup = await screen.findByRole('alertdialog');
  const dialog = within(popup);
  expect(dialog.getByText(/This folder may have changes that have not synced/)).toBeVisible();
  expect(popup).toHaveAccessibleDescription(/This folder may have changes that have not synced/);
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ phase: 'syncing', pending: 1, safety: safety() }),
    }),
  );
  expect(
    await dialog.findByText(/This folder may have changes that have not synced/),
  ).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) }));
  await expect.poll(() => dialog.queryByText(/changes that have not synced/)).toBeNull();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
});

test('changes found while the confirmation is open are announced and join its description', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const popup = await screen.findByRole('alertdialog');
  const dialog = within(popup);
  expect(dialog.queryByText(/changes that have not synced/)).toBeNull();
  const liveRegions = dialog.getAllByRole('status');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ phase: 'syncing', pending: 1, safety: safety() }),
    }),
  );
  const warning = await dialog.findByText(/This folder may have changes that have not synced/);
  expect(liveRegions).toContain(warning.closest('[role="status"]'));
  expect(popup).toHaveAccessibleDescription(/This folder may have changes that have not synced/);
});

test('an open confirmation holds while the window stops reporting this brain', async () => {
  mount(folderState({ safety: safety() }));
  const brain = appliedWindowView();
  if (brain === null) throw new Error('Missing applied brain report');
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  const dialog = within(await screen.findByRole('alertdialog'));
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
  act(() => noteAppliedReport({ kind: 'other', place: null }));
  expect(await dialog.findByText('Checking for changes that have not synced')).toBeVisible();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeDisabled();
  act(() => noteAppliedReport(brain));
  await expect
    .poll(() => dialog.queryByText('Checking for changes that have not synced'))
    .toBeNull();
  expect(dialog.getByRole('button', { name: 'Remove from this device' })).toBeEnabled();
});

async function openRemoval() {
  await userEvent.click(await screen.findByRole('button', { name: 'Remove from this device' }));
  return within(
    await screen.findByRole('alertdialog', { name: 'Remove Field notes from this device?' }),
  );
}

test.each([
  ['signed-out', 'Sign in to this brain to remove its folder from this device.'],
  ['folder-changed', 'This brain is now linked to a different folder. Nothing was removed.'],
  [
    'stop-refused',
    'The folder is still linked because OpenKnowledge can’t save some edits. Keep OpenKnowledge open and try again when it can save files on this device.',
  ],
  [
    'trash-refused',
    'OpenKnowledge didn’t move the folder to the Trash, so nothing was removed. The folder is still linked. Choose Stop syncing to keep its files where they are.',
  ],
  [
    'moved-not-turned-off',
    'Your folder moved to the Trash, but it’s still linked. Choose Stop syncing to finish.',
  ],
  [
    'error',
    'OpenKnowledge couldn’t confirm whether the folder was removed. Check its location and the Trash before trying again.',
  ],
  [
    'folder-missing',
    'OpenKnowledge couldn’t find the folder at this location, so nothing was moved to the Trash. The folder is still linked.',
  ],
] as const)('a %s removal explains the result inside the confirmation', async (reason, message) => {
  mount(folderState({ safety: safety() }), undefined, {
    removeFolder: async () => ({ ok: false, reason, message: RAW_FOLDER_ERROR }),
  });
  const dialog = await openRemoval();
  await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent(message);
  expect(dialog.queryByText(RAW_FOLDER_ERROR)).toBeNull();
  expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  if (
    reason === 'folder-missing' ||
    reason === 'moved-not-turned-off' ||
    reason === 'trash-refused'
  ) {
    expect(dialog.getByRole('button', { name: 'Stop syncing' })).toBeEnabled();
  }
});

test('a changed synced path needs fresh consent before a removal can be sent', async () => {
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(async () => ({ ok: true }));
  const bridge = mount(folderState(), undefined, { removeFolder });
  await openRemoval();
  const nextFolder = '/Volumes/Fieldwork/Observations';
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ folder: nextFolder }) }));
  await expect.poll(shownPath).toBe(nextFolder);
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  expect(removeFolder).not.toHaveBeenCalled();
  const fresh = await openRemoval();
  expect(fresh.getByText(nextFolder)).toBeVisible();
  expect(fresh.queryByText(FOLDER)).toBeNull();
});

test('a missing folder refusal offers Stop syncing without asking again', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
  const removeFolder = vi.fn<FolderBridge['removeFolder']>(() => pending.promise);
  const turnedOff = Promise.withResolvers<void>();
  const bridge = mount(
    folderState({ safety: safety() }),
    (b) =>
      b.unbindFolder.mockImplementation(async () => {
        await turnedOff.promise;
        b.emit({ projectUrl: BRAIN_URL, state: null });
        return { ok: true };
      }),
    { removeFolder },
  );
  const dialog = await openRemoval();
  await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
  await expect
    .element(await dialog.findByRole('button', { name: 'Removing' }))
    .toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: {
          ...safety(),
          phase: 'paused',
          holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
        },
      }),
    }),
  );
  await act(async () =>
    pending.resolve({ ok: false, reason: 'folder-missing', message: RAW_FOLDER_ERROR }),
  );
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'OpenKnowledge couldn’t find the folder at this location, so nothing was moved to the Trash. The folder is still linked.',
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Stop syncing' }));
  await expect
    .element(await dialog.findByRole('button', { name: 'Stopping' }))
    .toHaveAttribute('aria-busy', 'true');
  await act(async () => turnedOff.resolve());
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(bridge.unbindFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  expect(removeFolder).toHaveBeenCalledTimes(1);
});

test('confirming a replacement folder makes removal available again', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
  const bridge = mount(folderState({ safety: safety() }), undefined, {
    removeFolder: () => pending.promise,
    confirmFolderReplacement: async () => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) });
      return { ok: true, status: safety() };
    },
  });
  const dialog = await openRemoval();
  await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
  await expect
    .element(await dialog.findByRole('button', { name: 'Removing' }))
    .toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: safety(['root-replaced']),
      }),
    }),
  );
  await act(async () =>
    pending.resolve({ ok: false, reason: 'folder-missing', message: RAW_FOLDER_ERROR }),
  );
  expect(await dialog.findByRole('alert')).toHaveTextContent(
    'OpenKnowledge couldn’t find the folder at this location, so nothing was moved to the Trash. The folder is still linked.',
  );
  await userEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  const useFolder = await screen.findByRole('button', { name: 'Use this folder' });
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
  await userEvent.click(useFolder);
  const replace = within(
    await screen.findByRole('alertdialog', { name: 'Use this folder instead?' }),
  );
  await userEvent.click(replace.getByRole('button', { name: 'Use this folder' }));
  expect(await screen.findByRole('button', { name: 'Remove from this device' })).toBeVisible();
});

test('a folder that goes missing before removal is confirmed closes the confirmation', async () => {
  const bridge = mount(folderState({ safety: safety() }));
  await openRemoval();
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: safety(['root-missing']),
      }),
    }),
  );
  await screen.findByText('Folder not found');
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
});

test.each(['busy', 'not-bound', 'error'] as const)(
  'a %s removal answer follows the other window',
  async (reason) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<FolderBridge['removeFolder']>>>();
    const shown = vi.spyOn(toast, 'show');
    onTestFinished(() => {
      shown.mockRestore();
      toast.clearAll();
    });
    const bridge = mount(folderState({ safety: safety() }), undefined, {
      removeFolder: () => pending.promise,
    });
    const dialog = await openRemoval();
    await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
    await expect
      .element(await dialog.findByRole('button', { name: 'Removing' }))
      .toHaveAttribute('aria-busy', 'true');
    if (reason !== 'busy') act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    await act(async () => pending.resolve({ ok: false, reason, message: RAW_FOLDER_ERROR }));
    const surviving = await screen.findByRole('button', {
      name: reason === 'busy' ? 'Remove from this device' : 'Choose folder',
    });
    await expect.element(surviving).toHaveFocus();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    if (reason !== 'busy') {
      expect(screen.queryByRole('button', { name: 'Remove from this device' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Stop syncing' })).toBeNull();
    }
    const tones = shown.mock.calls.map(([notice]) => notice.tone);
    expect(tones).not.toContain('success');
    if (reason !== 'error') expect(tones).not.toContain('error');
  },
);

test('a folder stopped in another window dismisses the unsubmitted confirmation quietly', async () => {
  const success = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    success.mockRestore();
    toast.clearAll();
  });
  const bridge = mount(folderState());
  await openRemoval();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  await expect.element(await screen.findByRole('button', { name: 'Choose folder' })).toHaveFocus();
  expect(screen.queryByRole('region', { name: 'Danger zone' })).toBeNull();
  expect(success.mock.calls.map(([notice]) => notice.tone)).not.toContain('success');
});

test.each(['trash-refused', 'moved-not-turned-off'] as const)(
  'a %s result closes quietly when another window stops syncing the folder',
  async (reason) => {
    const bridge = mount(folderState({ safety: safety() }), undefined, {
      removeFolder: async () => ({ ok: false, reason, message: RAW_FOLDER_ERROR }),
    });
    const dialog = await openRemoval();
    await userEvent.click(dialog.getByRole('button', { name: 'Remove from this device' }));
    await expect.element(dialog.getByRole('alert')).toBeVisible();
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
    await expect
      .element(await screen.findByRole('button', { name: 'Choose folder' }))
      .toHaveFocus();
  },
);

function stoppingFrom(folder: string): CloudFolderState {
  const since = Date.now();
  return folderState({
    folder,
    phase: 'paused',
    safety: {
      ...safety(),
      phase: 'paused',
      holds: [
        {
          kind: 'binding-disabled',
          since,
          detail: { cause: 'turned-off' },
          causes: [{ since, detail: { cause: 'turned-off' } }],
        },
      ],
    },
  });
}

function watchText(isInBetween: (text: string) => boolean) {
  const seen: string[] = [];
  const check = (text: string | null) => {
    if (text !== null && isInBetween(text)) seen.push(text);
  };
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) check(node.textContent);
      if (record.type === 'characterData') check(record.target.textContent);
    }
    check(document.body.textContent);
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    observer.takeRecords();
    check(document.body.textContent);
    return seen;
  };
}

const STOPPED_NOTICE = /Syncing was stopped for this folder|Paused since/;

test('Stop syncing shows nothing in between: the rows and dialog stay as they were, then the unlinked row appears once', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.unbindFolder.mockReturnValue(answer.promise),
  );
  const { dialog, confirm } = await openStopSyncing();
  let answered = false;
  const inBetween = watchText(
    (text) =>
      STOPPED_NOTICE.test(text) ||
      /\bPaused\b/.test(text) ||
      (/No folder linked/.test(text) && !answered),
  );
  await userEvent.click(confirm);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  expect(screen.getByText('In sync')).toBeInTheDocument();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await act(async () => {});
  expect(screen.getByText('In sync')).toBeInTheDocument();
  expect(shownPath()).toBe(FOLDER);
  expect(within(dialog).getByRole('button', { name: 'Stopping' })).toHaveAttribute(
    'aria-busy',
    'true',
  );
  answered = true;
  await act(async () => answer.resolve({ ok: true }));
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  await expect.poll(() => screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.queryByText(/Last linked/)).toBeNull();
  expect(inBetween()).toEqual([]);
});

test('an open-folder error clears once the folder is found again', async () => {
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.openFolder.mockResolvedValue({ ok: false, reason: 'folder-missing' }),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Open folder' }));
  expect(await screen.findByTestId('folder-sync-open-error')).toHaveTextContent('Folder not found');

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: missing() }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ safety: safety() }) }));

  expect(await screen.findByText('In sync')).toBeVisible();
  expect(screen.queryByTestId('folder-sync-open-error')).toBeNull();
});

function headerBadge(): HTMLElement | null {
  return screen.queryByTestId('cloud-folder-badge');
}

test('a Stop syncing the background host is slow to finish raises nothing in the header', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  const bridge = installDesktop(folderState({ safety: safety() }));
  bridge.unbindFolder.mockReturnValue(answer.promise);
  renderFolderSync();
  const { confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();

  await act(async () => answer.resolve({ ok: true }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();
});

test('a Change folder the background host is slow to finish raises nothing in the header', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = installDesktop(folderState({ safety: safety() }));
  bridge.changeFolder.mockReturnValue(answer.promise);
  renderFolderSync();
  await userEvent.click(await screen.findByRole('button', { name: 'Change folder' }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();

  await act(async () => answer.resolve({ ok: true, folder: '/Users/ada/Elsewhere' }));
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ folder: '/Users/ada/Elsewhere', safety: safety() }),
    }),
  );
  act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
  expect(headerBadge()).toBeNull();
});

test('a Stop syncing whose new state never arrives stops waiting, so the dialog is not left busy', async () => {
  const answer = Promise.withResolvers<CloudFolderUnbindResult>();
  mount(folderState({ safety: safety() }), (bridge) =>
    bridge.unbindFolder.mockReturnValue(answer.promise),
  );
  const { dialog, confirm } = await openStopSyncing();
  await userEvent.click(confirm);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await act(async () => answer.resolve({ ok: true }));
  expect(within(dialog).getByRole('button', { name: 'Stopping' })).toHaveAttribute(
    'aria-busy',
    'true',
  );
  act(() => {
    vi.advanceTimersByTime(FOLDER_LINK_CATCH_UP_MS);
  });
  vi.useRealTimers();
  await expect.poll(() => screen.queryByRole('button', { name: 'Stopping' })).toBeNull();
  expect(screen.getByText('In sync')).toBeInTheDocument();
});

test('Change folder shows nothing in between, and waits for the new folder even when the answer comes first', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockReturnValue(answer.promise),
  );
  const change = await screen.findByRole('button', { name: 'Change folder' });
  const inBetween = watchText(
    (text) =>
      STOPPED_NOTICE.test(text) ||
      /\bPaused\b/.test(text) ||
      /No folder linked|Choose folder/.test(text),
  );
  await userEvent.click(change);
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: stoppingFrom(FOLDER) }));
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  await act(async () => answer.resolve({ ok: true, folder: ELSEWHERE }));
  expect(shownPath()).toBe(FOLDER);
  expect(screen.getByText('In sync')).toBeVisible();
  expect(change).toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({ folder: ELSEWHERE, phase: 'starting', safety: safety() }),
    }),
  );
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(screen.getByText('Starting')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Change folder' })).toHaveAttribute(
    'aria-busy',
    'false',
  );
  expect(inBetween()).toEqual([]);
});

test('Change folder to a folder whose sync could not start waits for the new folder, then shows its error and retry', async () => {
  const answer = Promise.withResolvers<CloudFolderBindResult>();
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockReturnValue(answer.promise),
  );
  const change = await screen.findByRole('button', { name: 'Change folder' });
  await userEvent.click(change);
  await act(async () =>
    answer.resolve({
      ok: false,
      reason: 'not-started',
      folder: ELSEWHERE,
      message: RAW_FOLDER_ERROR,
    }),
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "This folder is linked, but folder sync couldn't start.",
  );
  expect(screen.queryByText(RAW_FOLDER_ERROR)).toBeNull();
  expect(shownPath()).toBe(FOLDER);
  expect(change).toHaveAttribute('aria-busy', 'true');
  act(() =>
    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        folder: ELSEWHERE,
        phase: 'error',
        lastError: 'This computer could not start a process for folder sync.',
        startRetry: 'waiting',
      }),
    }),
  );
  await expect.poll(shownPath).toBe(ELSEWHERE);
  expect(screen.getByTestId('cloud-folder-retrying-hint')).toHaveTextContent(
    'OpenKnowledge keeps trying on its own',
  );
  expect(screen.getByRole('button', { name: 'Retry now' })).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a refusal goes away when the folder turns out to be missing', async () => {
  const bridge = mount(folderState({ safety: safety() }), (bridge) =>
    bridge.changeFolder.mockResolvedValue(REFUSED),
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Change folder' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
  );
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: missing() }));
  expect(await screen.findByText('Folder not found')).toBeVisible();
  expect(
    screen.queryByText(
      "That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.",
    ),
  ).toBeNull();
});

test.each([1000, 1280, 1600])(
  'at %ipx wide, the Choose folder dialog shows every action inside it',
  async (width) => {
    const before = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => page.viewport(before.width, before.height));
    await page.viewport(width, 800);
    mount(null);
    const dialog = await setup();
    await dialog.findByText(FOLDER);
    const popup = screen.getByRole('dialog', { name: 'Choose folder' }).getBoundingClientRect();
    for (const name of ['Cancel', 'Choose another folder', 'Use this folder']) {
      const button = dialog.getByRole('button', { name }).getBoundingClientRect();
      expect(button.left).toBeGreaterThanOrEqual(popup.left);
      expect(button.right).toBeLessThanOrEqual(popup.right);
      expect(button.bottom).toBeLessThanOrEqual(popup.bottom);
    }
  },
);

test('a folder whose sync stopped unexpectedly says so and offers one restart', async () => {
  const restarted = Promise.withResolvers<void>();
  const bridge = mount(
    folderState({ phase: 'paused', pauseReason: 'crashed', safety: safety() }),
    (bridge) => bridge.retryFolder.mockReturnValue(restarted.promise),
  );
  expect(await screen.findByText('Folder sync stopped unexpectedly')).toBeVisible();
  expect(screen.queryByText('Paused')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  const restart = screen.getByRole('button', { name: 'Restart folder sync' });
  await userEvent.dblClick(restart);
  await expect.element(restart).toHaveAttribute('aria-busy', 'true');
  expect(bridge.retryFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  await act(async () => restarted.resolve());
  await expect.element(restart).toHaveAttribute('aria-busy', 'false');
});

test('the status line carries its full text as its hover title, for when the row cuts it short', async () => {
  mount(folderState({ phase: 'paused', pauseReason: 'crashed', safety: safety() }));
  const status = await screen.findByText('Folder sync stopped unexpectedly');
  expect(status).toHaveAttribute('title', 'Folder sync stopped unexpectedly');
  expect(getComputedStyle(status).textOverflow).toBe('ellipsis');
});

test('a folder paused because its account signed out says why, with no restart', async () => {
  mount(folderState({ phase: 'paused', pauseReason: 'signed-out', safety: safety() }));
  expect(await screen.findByText('Paused · Sign in to continue')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Restart|Retry/ })).toBeNull();
});

test('a pause the notice above already explains is not explained again in the row', async () => {
  mount(
    folderState({
      phase: 'paused',
      pauseReason: 'signed-out',
      safety: safety(['access-unavailable']),
    }),
  );
  const notice = within(await screen.findByRole('alert'));
  expect(notice.getByText('Access to this brain is unavailable')).toBeVisible();
  expect(screen.getByText('Paused', { exact: true })).toBeVisible();
  expect(screen.queryByText(/Sign in to continue/)).toBeNull();
});

test.each([
  [
    'registration first, as the sync process reports it',
    ['folder-sync-unregistered', 'folder-sync-forbidden'],
  ],
  ['refusal first', ['folder-sync-forbidden', 'folder-sync-unregistered']],
] as const)(
  'a registering folder the cloud refused shows the access problem, not Connecting (%s)',
  async (_order, order) => {
    const causes = order.map((cause, index) => ({ since: index + 1, detail: { cause } }));
    mount(
      folderState({
        phase: 'paused',
        safety: {
          ...safety(),
          phase: 'paused',
          holds: [{ kind: 'access-unavailable', since: 1, detail: { cause: order[0] }, causes }],
        },
      }),
    );
    const notice = within(await screen.findByRole('alert'));
    expect(notice.getByText('Access to this brain is unavailable')).toBeVisible();
    expect(screen.getByText('Paused', { exact: true })).toBeVisible();
    expect(screen.queryByText('Connecting')).toBeNull();
  },
);

test('a folder already retrying shows that it is, and offers nothing to press', async () => {
  mount(folderState({ phase: 'starting', startRetry: 'starting', safety: safety() }));
  const retrying = await screen.findByRole('button', { name: 'Retrying' });
  expect(retrying).toHaveAttribute('aria-disabled', 'true');
});

test('the Stop syncing dialog keeps its words until it has closed', async () => {
  mount(folderState({ safety: safety() }), (bridge) =>
    bridge.unbindFolder.mockImplementation(async () => {
      bridge.emit({ projectUrl: BRAIN_URL, state: null });
      return { ok: true };
    }),
  );
  const { dialog, confirm } = await openStopSyncing();
  const words = `${FOLDER} stops syncing and keeps its files.`;
  expect(dialog.textContent).toContain(words);
  const blanked: string[] = [];
  const check = () => {
    if (dialog.isConnected && !(dialog.textContent ?? '').includes(words))
      blanked.push(dialog.textContent ?? '');
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  await userEvent.click(confirm);
  expect(await screen.findByText(NOT_LINKED)).toBeVisible();
  await expect.poll(() => dialog.isConnected).toBe(false);
  observer.takeRecords();
  expect(blanked).toEqual([]);
});

test('Manage background sync opens Startup and background from below the linked folder', async () => {
  installDesktop(folderState(), { iconPlace: 'menu-bar' });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ badge: false, device });
  const group = await screen.findByRole('region', { name: 'Background sync' });
  const folder = screen.getByRole('region', { name: 'Folder sync' });
  expect(within(folder).getByRole('button', { name: 'Stop syncing' })).toBeVisible();
  expect(folder.compareDocumentPosition(group)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(within(group).getByText('Enable background sync')).toBeVisible();
  expect(within(group).getByText('This folder syncs only while the app is open')).toBeVisible();
  within(group).getByRole('link', { name: 'Manage' }).focus();
  await userEvent.keyboard('{Enter}');
  expect(
    await screen.findByRole('heading', { name: 'Startup and background', level: 1 }),
  ).toBeVisible();
  expect(router.state.location.pathname).toBe('/~/account/background-process');
});

test('Manage asks about uploads still running in the brain and stays on Folder sync when they are kept', async () => {
  installDesktop(folderState(), { iconPlace: 'menu-bar' });
  initializeBrainScope({ brainPath: '/acme/field-notes' });
  onTestFinished(() => initializeBrainScope({ brainPath: null }));
  onTestFinished(resetBrainSwitchForTests);
  onTestFinished(resetLeaveRequestsForTests);
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => new Promise<Response>(() => {})),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => __resetCloudUploadQueueForTests());
  queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentPath: 'notes.md',
  });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ badge: false, device });
  renderWithI18n(<SwitchUploadsPrompt />);
  const group = await screen.findByRole('region', { name: 'Background sync' });
  const folderSync = router.state.location.pathname;
  within(group).getByRole('link', { name: 'Manage' }).focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => expect(currentLeaveRequests()).toHaveLength(1));
  const [question] = currentLeaveRequests();
  if (question === undefined) throw new Error('Missing uploads question');
  expect(renderedMessageText(question.description)).toBe(
    'Switching to Startup and background stops the uploads still running in this brain.',
  );
  await act(async () => question.stay.run());
  expect(router.state.location.pathname).toBe(folderSync);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('background sync waits for the device read and appears for an off, read-only setting', async () => {
  const place = Promise.withResolvers<BackgroundHostIconPlace | null>();
  installDesktop(folderState({ phase: 'needs-attention' }), { iconPlace: place.promise });
  const device = createDeviceSettingsFixture();
  const held = Promise.withResolvers<Response>();
  device.endpoint.answerLocal('device.settings.get', () => held.promise);
  renderFolderSync({ badge: false, device });
  expect(await screen.findByRole('button', { name: 'Stop syncing' })).toBeVisible();
  await act(async () => {
    place.resolve('menu-bar');
    await place.promise;
  });
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  await act(async () =>
    held.resolve(
      Response.json({
        settings: {
          'background.showIcon': {
            value: false,
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: 2, column: 3 },
      }),
    ),
  );
  expect(await screen.findByRole('region', { name: 'Background sync' })).toBeVisible();
});

test('background sync stays hidden once the icon is turned on', async () => {
  installDesktop(folderState(), { iconPlace: 'menu-bar' });
  const device = createDeviceSettingsFixture();
  renderFolderSync({ badge: false, device });
  expect(await screen.findByRole('region', { name: 'Background sync' })).toBeVisible();
  await device.settings.update({ set: { 'background.showIcon': true } });
  await act(() => device.client.invalidateQueries({ queryKey: DEVICE_SETTINGS_KEY }));
  await vi.waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull(),
  );
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
});

test('background sync stays hidden once no folder is linked', async () => {
  const bridge = installDesktop(folderState(), { iconPlace: 'menu-bar' });
  const device = createDeviceSettingsFixture();
  renderFolderSync({ badge: false, device });
  expect(await screen.findByRole('region', { name: 'Background sync' })).toBeVisible();
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
  expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
});

async function openFolderSyncBeforeTheIconAnswer() {
  const answer = Promise.withResolvers<BackgroundHostIconPlace | null>();
  installDesktop(folderState(), { iconPlace: answer.promise });
  const device = createDeviceSettingsFixture();
  const { router } = renderFolderSync({ at: 'editor', badge: false, device });
  await expect.poll(() => device.client.getQueryState(DEVICE_SETTINGS_KEY)?.status).toBe('success');
  await openFolderSyncSettings(router);
  expect(await screen.findByRole('button', { name: 'Stop syncing' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  return answer;
}

test.for(['menu-bar', 'tray', 'none'] as const)(
  'background sync waits for the app to say where its icon goes, then appears (%s)',
  async (place) => {
    const answer = await openFolderSyncBeforeTheIconAnswer();
    await act(async () => answer.resolve(place));
    const group = await screen.findByRole('region', { name: 'Background sync' });
    expect(within(group).getByRole('link', { name: 'Manage' })).toBeVisible();
  },
);

test('background sync stays hidden where the app has no place for its icon', async () => {
  const answer = await openFolderSyncBeforeTheIconAnswer();
  await act(async () => {
    answer.resolve(null);
    await answer.promise;
  });
  expect(screen.queryByRole('region', { name: 'Background sync' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop syncing' })).toBeVisible();
});

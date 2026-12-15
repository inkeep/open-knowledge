import type {
  CloudFolderSafety,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  installDesktop,
  LEGACY_RECOVERY,
  renderFolderSync,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';

const LOSS_COPY =
  'Some unsaved edits may have been lost because folder sync quit before it could save them. Check your recent changes in this folder';

const CUSTODY_LOST_TEXT =
  'This folder has no saved sync state. In folder settings, choose Stop syncing, then Choose folder and pick an empty folder.';

afterEach(() => {
  uninstallDesktop();
});

function readyPhase(phase: CloudFolderSafety['phase']): CloudFolderSafety {
  return { bindingId: 'binding-1', generation: 3, phase, holds: [], rescanRequired: false };
}

describe('Folder sync settings: the status under the folder path', () => {
  test('a stopped host shows its last error under the status line', async () => {
    installDesktop(folderState({ phase: 'error', lastError: 'host crashed' }));
    renderFolderSync({ badge: false });

    expect((await screen.findByTestId('folder-sync-status')).textContent).toBe(
      'Folder sync stopped',
    );
    expect(screen.getByText('host crashed')).toBeVisible();
  });

  test('a prolonged wait names the path that is still changing in the one status line, with no extra lines', async () => {
    installDesktop(
      folderState({
        phase: 'syncing',
        pending: 2,
        safety: {
          ...readyPhase('settling'),
          settling: {
            phase: 'settling',
            generation: 2,
            outboundOpen: false,
            waitingSinceMs: Date.UTC(2026, 9, 21, 9, 30),
            activePath: 'notes/busy.md',
            pendingRelevance: 1,
            rescanRequired: false,
            hintCount: 1,
          },
        },
      }),
    );
    renderFolderSync({ badge: false });

    const status = await screen.findByTestId('folder-sync-status');
    expect(status.textContent).toBe(
      'Waiting for changes to finish · Still changing: notes/busy.md',
    );
    expect(status.getAttribute('title')).toBe(status.textContent);
    expect(getComputedStyle(status).textOverflow).toBe('ellipsis');
    expect(screen.getAllByText(/Waiting for (local )?changes to finish/)).toHaveLength(1);
  });

  test('a wait with no path changing yet says since when', async () => {
    installDesktop(
      folderState({
        phase: 'syncing',
        pending: 2,
        safety: {
          ...readyPhase('settling'),
          settling: {
            phase: 'settling',
            generation: 2,
            outboundOpen: false,
            waitingSinceMs: 1,
            activePath: null,
            pendingRelevance: 1,
            rescanRequired: false,
            hintCount: 1,
          },
        },
      }),
    );
    renderFolderSync({ badge: false });

    const status = await screen.findByTestId('folder-sync-status');
    expect(status.textContent).toMatch(/^Waiting for changes to finish · Waiting since \S/);
    expect(status.textContent).not.toContain('Still changing');
  });

  test('every reason sync is paused is listed with its own fix, most important first', async () => {
    installDesktop(
      folderState({
        phase: 'paused',
        safety: {
          ...readyPhase('paused'),
          holds: ['bulk-review-required', 'branch-mismatch', 'branch-selection-required'].map(
            (kind) => ({ kind, since: 1, detail: {} }),
          ),
        },
      }),
    );
    renderFolderSync({ badge: false });

    const panel = await screen.findByTestId('cloud-folder-safety');
    expect(
      within(panel)
        .getAllByTestId('cloud-folder-hold')
        .map((item) => item.getAttribute('data-hold-kind')),
    ).toEqual(['branch-selection-required', 'branch-mismatch', 'bulk-review-required']);
    expect(within(panel).getByRole('button', { name: 'Review changes' })).toBeVisible();
  });

  test('the outcome of applied changes shows on the page, alongside the reason sync is paused', async () => {
    installDesktop(
      folderState({
        phase: 'paused',
        safety: {
          ...readyPhase('paused'),
          holds: [{ kind: 'outcome-checking', since: 1, detail: {} }],
          pendingOutcomeCount: 1,
          outcomes: { applied: 3, refused: 0, checking: 1, notAttempted: 4, interrupted: false },
        },
      }),
    );
    renderFolderSync({ badge: false });

    const outcomes = await screen.findByTestId('cloud-folder-outcomes');
    expect(within(outcomes).getByTestId('cloud-folder-outcomes-checking').textContent).toBe(
      'Checking whether 1 change was applied',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcome-applied').textContent).toBe(
      'Applied3',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcome-not-attempted').textContent).toBe(
      'Not attempted4',
    );
  });

  test('the outcome of applied changes stays on the page once nothing holds sync', async () => {
    installDesktop(
      folderState({
        safety: {
          ...readyPhase('ready'),
          outcomes: { applied: 2, refused: 1, checking: 0, notAttempted: 0, interrupted: true },
        },
      }),
    );
    renderFolderSync({ badge: false });

    const outcomes = await screen.findByTestId('cloud-folder-outcomes');
    expect(within(outcomes).getByTestId('cloud-folder-outcome-refused').textContent).toBe(
      'Not applied1',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcomes-interrupted')).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
  });
});

describe('Folder sync settings: opening the folder', () => {
  test('the folder button beside the path asks the host to open the folder, and a missing folder is reported', async () => {
    const bridge = installDesktop(folderState());
    renderFolderSync({ badge: false });

    const open = await screen.findByRole('button', { name: 'Open folder' });
    await userEvent.click(open);
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    bridge.openFolder.mockResolvedValue({ ok: false, reason: 'folder-missing' });
    await userEvent.click(open);
    expect((await screen.findByTestId('folder-sync-open-error')).textContent).toBe(
      'Folder not found',
    );
  });
});

describe('Folder sync settings: repairing and restarting folder sync', () => {
  test('Repair folder sync on an identity-less provider confirms before it runs', async () => {
    const bridge = installDesktop(folderState(LEGACY_RECOVERY));
    renderFolderSync({ badge: false });

    expect((await screen.findByTestId('cloud-folder-repair')).textContent).toBe(
      'Repair folder sync',
    );
    await userEvent.click(await screen.findByTestId('cloud-folder-repair'));
    expect(bridge.repairFolder).not.toHaveBeenCalled();
    expect((await screen.findByTestId('cloud-folder-repair-confirm-text')).textContent).toContain(
      'Rescans the folder and reconnects every file that isn',
    );

    await userEvent.click(await screen.findByTestId('cloud-folder-repair-cancel'));
    expect(bridge.repairFolder).not.toHaveBeenCalled();

    await userEvent.click(await screen.findByTestId('cloud-folder-repair'));
    await userEvent.click(await screen.findByTestId('cloud-folder-repair-confirm'));
    expect(bridge.repairFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test('a refused repair says why in our own words', async () => {
    const bridge = installDesktop(folderState(LEGACY_RECOVERY));
    bridge.repairFolder.mockResolvedValue({ ok: false, reason: 'busy', message: 'lock held' });
    renderFolderSync({ badge: false });

    await userEvent.click(await screen.findByTestId('cloud-folder-repair'));
    await userEvent.click(await screen.findByTestId('cloud-folder-repair-confirm'));
    expect((await screen.findByTestId('cloud-folder-command-error')).textContent).toBe(
      'Folder sync is busy. Try again in a moment.',
    );
    expect(document.body.textContent).not.toContain('lock held');
  });

  test('a folder whose recovery is automatic offers no Repair folder sync', async () => {
    installDesktop(folderState());
    renderFolderSync({ badge: false });
    await screen.findByTestId('folder-sync-status');
    expect(screen.queryByTestId('cloud-folder-repair')).toBeNull();
  });

  test.each([
    [folderState({ phase: 'error', lastError: 'host crashed' })],
    [folderState({ phase: 'paused', pauseReason: 'crashed' })],
    [folderState({ phase: 'paused', pauseReason: 'crashed', restartable: true })],
    [folderState({ phase: 'paused', pauseReason: 'folder-missing', restartable: true })],
  ])(
    'Restart folder sync restarts a stopped host, including for an older background process, %#',
    async (state) => {
      const bridge = installDesktop(state);
      renderFolderSync({ badge: false });

      expect((await screen.findByTestId('cloud-folder-retry')).textContent).toBe(
        'Restart folder sync',
      );
      expect(screen.queryByTestId('cloud-folder-retrying-hint')).toBeNull();
      await userEvent.click(await screen.findByTestId('cloud-folder-retry'));
      expect(bridge.retryFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    },
  );

  test.each([
    [
      folderState({
        phase: 'paused',
        pauseReason: 'locked',
        startRetry: 'waiting',
        restartable: false,
      }),
    ],
    [
      folderState({
        phase: 'paused',
        pauseReason: 'cap',
        startRetry: 'waiting',
        restartable: false,
      }),
    ],
    [
      folderState({
        phase: 'error',
        lastError: 'sqlite would not open',
        startRetry: 'waiting',
        restartable: false,
      }),
    ],
  ])('a folder that keeps trying on its own says so and offers to retry now, %#', async (state) => {
    const bridge = installDesktop(state);
    renderFolderSync({ badge: false });

    expect((await screen.findByTestId('cloud-folder-retrying-hint')).textContent).toBe(
      'OpenKnowledge keeps trying on its own',
    );
    expect(screen.getByTestId('cloud-folder-retry').textContent).toBe('Retry now');
    await userEvent.click(screen.getByTestId('cloud-folder-retry'));
    expect(bridge.retryFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test.each([
    [folderState()],
    [folderState({ phase: 'paused', pauseReason: 'auth', restartable: false })],
    [folderState({ phase: 'paused', pauseReason: 'host-too-old', restartable: false })],
    [folderState({ phase: 'paused', pauseReason: 'cap', restartable: false })],
    [folderState({ phase: 'paused', pauseReason: 'folder-missing', restartable: false })],
    [folderState({ phase: 'error', lastError: CUSTODY_LOST_TEXT, restartable: false })],
    [folderState({ phase: 'paused', pauseReason: 'locked' })],
  ])(
    'Restart is absent where pressing it cannot start a host, and nothing claims to retry, %#',
    async (state) => {
      installDesktop(state);
      renderFolderSync({ badge: false });

      await screen.findByTestId('folder-sync-path');
      expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
      expect(screen.queryByTestId('cloud-folder-retrying-hint')).toBeNull();
    },
  );

  const WAITING = folderState({
    phase: 'paused',
    pauseReason: 'locked',
    startRetry: 'waiting',
    restartable: false,
  });
  const RETRY_STARTING = folderState({
    phase: 'starting',
    startRetry: 'starting',
    restartable: false,
  });

  test('Retry now keeps focus while the attempt starts, says so politely, and comes back if it fails', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    const button = await screen.findByTestId('cloud-folder-retry');
    await userEvent.click(button);
    expect(bridge.retryFolder).toHaveBeenCalledTimes(1);

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: RETRY_STARTING });
    });
    expect(screen.getByTestId('cloud-folder-retry')).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('Retrying');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe(
      'Trying again now',
    );
    await userEvent.keyboard('{Enter}');
    expect(bridge.retryFolder).toHaveBeenCalledTimes(1);

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: WAITING });
    });
    expect(document.activeElement).toBe(button);
    expect(button.textContent).toBe('Retry now');
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe(
      'OpenKnowledge keeps trying on its own',
    );
  });

  test('the Retrying button looks unavailable and ignores the pointer while it stays focusable', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    const button = await screen.findByTestId('cloud-folder-retry');
    expect(getComputedStyle(button).opacity).toBe('1');
    expect(getComputedStyle(button).pointerEvents).not.toBe('none');

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: RETRY_STARTING });
    });

    await vi.waitFor(() => expect(getComputedStyle(button).opacity).toBe('0.5'));
    expect(getComputedStyle(button).pointerEvents).toBe('none');
    button.focus();
    expect(document.activeElement).toBe(button);
  });

  test('Retry now that starts the folder moves focus to Change folder and says folder sync started again until a later pause', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    await userEvent.click(await screen.findByTestId('cloud-folder-retry'));

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: RETRY_STARTING });
    });
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'starting', startRetry: null, restartable: false }),
      });
    });

    expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Change folder' }));
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe(
      'Folder sync started again',
    );

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ startRetry: null }) });
    });
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe(
      'Folder sync started again',
    );

    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'offline', startRetry: null, reachable: false }),
      });
    });
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe('');
  });

  test('a retry whose start is refused for a cause the person must fix never says folder sync started again', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    await userEvent.click(await screen.findByTestId('cloud-folder-retry'));

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: RETRY_STARTING });
    });
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          phase: 'paused',
          pauseReason: 'auth',
          startRetry: null,
          restartable: false,
        }),
      });
    });

    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe('');
  });

  test('a folder that started again before the page opened is not announced', async () => {
    installDesktop(folderState({ phase: 'starting', startRetry: null, restartable: false }));
    renderFolderSync({ badge: false });

    await screen.findByTestId('folder-sync-path');
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe('');
  });

  test('a retry that succeeds after the person moved focus away from Retry now leaves focus where they put it', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    (await screen.findByTestId('cloud-folder-retry')).focus();
    const stop = screen.getByRole('button', { name: 'Stop syncing' });
    stop.focus();
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'starting', startRetry: null, restartable: false }),
      });
    });

    expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
    expect(document.activeElement).toBe(stop);
  });

  test('a folder whose automatic retries ran out says so and offers Restart folder sync', async () => {
    installDesktop(
      folderState({
        phase: 'error',
        lastError: 'sqlite would not open',
        startRetry: 'stopped',
        restartable: true,
      }),
    );
    renderFolderSync({ badge: false });

    expect((await screen.findByTestId('cloud-folder-retrying-hint')).textContent).toBe(
      'Could not sync, and automatic retries stopped',
    );
    expect(screen.getByTestId('cloud-folder-start-retry-status').textContent).toBe(
      'Could not sync, and automatic retries stopped',
    );
    expect(screen.getByTestId('cloud-folder-retry').textContent).toBe('Restart folder sync');
  });
});

describe('Folder sync settings: possible lost edits', () => {
  const LOSS_ROW = activityRow({
    id: 'a0',
    path: '',
    kind: 'info',
    at: Date.now() - 60_000,
    reason: 'unsaved-edits-may-be-lost',
    unseen: true,
  });

  function newerRows(count: number) {
    return Array.from({ length: count }, (_, index) =>
      activityRow({
        id: `a${index + 1}`,
        path: `media/photo-${index}.png`,
        kind: 'info',
        reason: 'asset-kept-both',
      }),
    );
  }

  function seeded(state: CloudFolderState) {
    return installDesktop(state);
  }

  test('a loss notice behind many newer rows is pinned above them, is not marked seen, and is still there next time', async () => {
    const bridge = seeded(folderState({ unseen: 1, activity: [...newerRows(25), LOSS_ROW] }));
    const view = renderFolderSync({ badge: false });

    const notice = await screen.findByTestId('cloud-folder-loss-notice');
    expect(notice.textContent).toContain(LOSS_COPY);
    const list = screen.getByTestId('cloud-folder-notices');
    expect(list.textContent).not.toContain(LOSS_COPY);
    expect(notice.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    await act(async () => {});
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    view.unmount();
    renderFolderSync({ badge: false });
    expect((await screen.findByTestId('cloud-folder-loss-notice')).textContent).toContain(
      LOSS_COPY,
    );
  });

  test('the loss notice comes before files that need attention', async () => {
    seeded(
      folderState({
        phase: 'needs-attention',
        unseen: 1,
        activity: [LOSS_ROW],
        stuck: [stuckDoc()],
      }),
    );
    renderFolderSync({ badge: false });

    const notice = await screen.findByTestId('cloud-folder-loss-notice');
    const firstStuck = (await screen.findAllByTestId('cloud-folder-stuck-row'))[0];
    if (firstStuck === undefined) throw new Error('no stuck row');
    expect(notice.compareDocumentPosition(firstStuck) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  test('marking other rows seen leaves the loss notice pinned', async () => {
    const other = activityRow({
      id: 'a1',
      kind: 'info',
      reason: 'delete-lost-to-edit',
      unseen: true,
    });
    const bridge = seeded(folderState({ unseen: 2, activity: [other, LOSS_ROW] }));
    renderFolderSync({ badge: false });

    await vi.waitFor(() => expect(bridge.markFolderSeen).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('cloud-folder-loss-notice').textContent).toContain(LOSS_COPY);
  });

  test('a loss notice that arrives while the page is open is announced on the page', async () => {
    const bridge = seeded(folderState());
    renderFolderSync({ badge: false });
    await screen.findByTestId('folder-sync-path');
    const announcement = screen.getByTestId('folder-sync-loss-announcement');
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.textContent).toBe('');

    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ unseen: 1, activity: [LOSS_ROW] }),
      });
    });

    expect(screen.getByTestId('folder-sync-loss-announcement')).toBe(announcement);
    expect(announcement.textContent).toBe(LOSS_COPY);
  });

  test('a Dismiss the host refuses keeps the notice and says it could not be dismissed', async () => {
    const bridge = seeded(folderState({ unseen: 1, activity: [LOSS_ROW] }));
    bridge.dismissFolderActivity.mockRejectedValueOnce(new Error('relay unavailable'));
    renderFolderSync({ badge: false });

    await userEvent.click(await screen.findByTestId('cloud-folder-loss-notice-dismiss'));

    expect((await screen.findByTestId('cloud-folder-command-error')).textContent).toBe(
      'Could not dismiss the notice. Try again.',
    );
    expect(screen.getByTestId('cloud-folder-command-error').getAttribute('role')).toBe('alert');
    expect(screen.getByTestId('cloud-folder-loss-notice').textContent).toContain(LOSS_COPY);
  });

  test('Dismiss removes the loss notice through the host and moves focus to Change folder', async () => {
    const bridge = seeded(folderState({ unseen: 1, activity: [LOSS_ROW] }));
    renderFolderSync({ badge: false });

    const dismiss = await screen.findByRole('button', {
      name: 'Dismiss the notice about unsaved edits',
    });
    expect(dismiss.textContent).toBe('Dismiss');
    await userEvent.click(dismiss);
    expect(bridge.dismissFolderActivity).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      rowId: 'a0',
    });
    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ unseen: 0, activity: [] }) });
    });

    expect(screen.queryByTestId('cloud-folder-loss-notice')).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Change folder' })),
    );
  });
});

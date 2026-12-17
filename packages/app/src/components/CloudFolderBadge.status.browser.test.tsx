import type {
  CloudFolderSafety,
  CloudFolderSafetyHold,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import {
  cloudFolderStateIsRead,
  getCloudFolderState,
  requestCloudFolderOpen,
  subscribeCloudFolderState,
} from '@/lib/cloud-folder-state';
import { FOLDER_ATTENTION_DELAY_MS } from '@/lib/folder-link';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  activityRow,
  BRAIN_URL,
  FOLDER,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  openBadge,
  renderBadge,
  stuckDoc,
  uninstallDesktop,
} from './CloudFolderBadge.test-helper';

const LOSS_COPY =
  'Some unsaved edits may have been lost because folder sync quit before it could save them. Check your recent changes in this folder';

afterEach(() => {
  uninstallDesktop();
  toast.clearAll();
});

function holdOf(kind: string, detail: CloudFolderSafetyHold['detail'] = {}): CloudFolderSafetyHold {
  return { kind, since: 1, detail };
}

function pausedBy(...holds: CloudFolderSafetyHold[]): Partial<CloudFolderState> {
  const safety: CloudFolderSafety = {
    bindingId: 'binding-1',
    generation: 3,
    phase: 'paused',
    holds,
    rescanRequired: false,
  };
  return { phase: 'paused', safety };
}

const NEEDS_ATTENTION = { phase: 'needs-attention', stuck: [stuckDoc()] } as const;

const UNSEEN_NOTICE = activityRow({
  id: 'kept-both',
  path: 'media/photo.png',
  kind: 'info',
  reason: 'asset-kept-both',
  unseen: true,
});

function withNotice(state: CloudFolderState): CloudFolderState {
  return { ...state, unseen: state.unseen + 1, activity: [UNSEEN_NOTICE, ...state.activity] };
}

async function badgeAfterRead(): Promise<HTMLElement | null> {
  await vi.waitFor(() => expect(getCloudFolderState(BRAIN_URL)).not.toBeUndefined());
  await act(async () => {});
  return screen.queryByTestId('cloud-folder-badge');
}

function popoverContent(): HTMLElement {
  const content = screen
    .getByTestId('cloud-folder-path')
    .closest<HTMLElement>('[data-slot="popover-content"]');
  if (content === null) throw new Error('the folder path is outside the popover');
  return content;
}

describe('CloudFolderBadge gating', () => {
  test('renders nothing outside a cloud brain window', async () => {
    installDesktop(folderState(NEEDS_ATTENTION), { shown: 'local' });
    renderBadge();
    await act(async () => {});
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('renders nothing in a note window', async () => {
    installDesktop(folderState(NEEDS_ATTENTION), { windowKind: 'note' });
    subscribeCloudFolderState(BRAIN_URL, () => {});
    renderBadge();
    await vi.waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    await act(async () => {});
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('renders nothing when the desktop bridge has no folder surface', async () => {
    installDesktop(folderState(NEEDS_ATTENTION));
    const desktop = window.okDesktop as unknown as { cloud: Record<string, unknown> };
    desktop.cloud.getFolderState = undefined;
    subscribeCloudFolderState(BRAIN_URL, () => {});
    renderBadge();
    await act(async () => {});
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });
});

describe('CloudFolderBadge with no folder or no readable folder state', () => {
  test('a brain with no folder linked shows nothing in the header', async () => {
    installDesktop(null);
    renderBadge();

    expect(await badgeAfterRead()).toBeNull();
    expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true);
    expect(screen.queryByRole('button', { name: /^Folder sync/ })).toBeNull();
    expect(screen.queryByTestId('cloud-folder-loss-announcement')).toBeNull();
  });

  test('a folder state that could not be read shows nothing and is not taken for no folder, and a request waits until it is read', async () => {
    const bridge = installDesktop(folderState(NEEDS_ATTENTION));
    bridge.getFolderState.mockRejectedValue(new Error('the background process did not answer'));
    const { router } = renderBadge();

    expect(await badgeAfterRead()).toBeNull();
    expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(false);
    act(() => requestCloudFolderOpen(BRAIN_URL));
    await act(async () => {});
    expect(inFolderSyncSettings(router)).toBe(false);

    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState(NEEDS_ATTENTION) }));

    expect(
      await screen.findByRole('button', { name: 'Folder sync: Needs attention' }),
    ).toBeVisible();
    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
  });
});

describe('CloudFolderBadge header indicator', () => {
  test.each([
    ['in sync', folderState()],
    ['starting', folderState({ phase: 'starting' })],
    ['downloading', folderState({ phase: 'downloading' })],
    ['syncing', folderState({ phase: 'syncing', pending: 3 })],
    ['fixing files', folderState({ phase: 'repairing' })],
    ['offline', folderState({ phase: 'offline', reachable: false })],
    [
      'connecting',
      folderState(pausedBy(holdOf('access-unavailable', { cause: 'folder-sync-unregistered' }))),
    ],
  ])('a folder %s shows nothing in the header', async (_phase, state) => {
    installDesktop(state);
    renderBadge();

    expect(await badgeAfterRead()).toBeNull();
    expect(screen.queryByRole('button', { name: /^Folder sync/ })).toBeNull();
  });

  test('an unseen notice shows a quiet icon with a dot, whose name and tooltip give the status', async () => {
    installDesktop(withNotice(folderState()));
    renderBadge();

    const trigger = await screen.findByRole('button', { name: 'Folder sync: In sync' });
    expect(trigger.textContent).toBe('');
    expect(trigger.getAttribute('data-variant')).toBe('ghost');
    expect(within(trigger).getByTestId('folder-link-unseen')).toBeTruthy();
    expect(trigger).toHaveAccessibleDescription('1 new notice about your files');
    await userEvent.hover(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Folder sync: In sync');
  });

  test('a possible lost edits notice keeps the quiet icon until it is dismissed', async () => {
    const loss = activityRow({
      id: 'loss',
      path: '',
      kind: 'info',
      reason: 'unsaved-edits-may-be-lost',
      unseen: true,
    });
    installDesktop(folderState({ phase: 'syncing', pending: 2, unseen: 1, activity: [loss] }));
    renderBadge();

    const trigger = await screen.findByRole('button', { name: 'Folder sync: Syncing' });
    expect(trigger.textContent).toBe('');
  });

  test.each([
    ['a branch change', folderState(pausedBy(holdOf('branch-mismatch'))), 'Paused', 'warning'],
    [
      'changes to review',
      folderState(pausedBy(holdOf('bulk-review-required'))),
      'Review changes',
      'warning',
    ],
    [
      'signing out',
      folderState({ phase: 'paused', pauseReason: 'signed-out' }),
      'Paused',
      'warning',
    ],
    ['files that need a person', folderState(NEEDS_ATTENTION), 'Needs attention', 'warning'],
    [
      'a missing folder',
      folderState(pausedBy(holdOf('root-missing', { cause: 'absent' }))),
      'Folder not found',
      'destructive',
    ],
    [
      'a folder reported missing by an older background process',
      folderState({ phase: 'paused', pauseReason: 'folder-missing' }),
      'Folder not found',
      'destructive',
    ],
    [
      'an unreadable folder',
      folderState(pausedBy(holdOf('root-missing', { cause: 'unreadable' }))),
      "Folder can't be read",
      'destructive',
    ],
    [
      'a replaced folder',
      folderState(pausedBy(holdOf('root-replaced'))),
      'Folder was replaced',
      'destructive',
    ],
    [
      'a stopped host',
      folderState({ phase: 'error', lastError: 'host crashed' }),
      'Folder sync stopped',
      'destructive',
    ],
  ])('%s shows the words "%s" in the %s tone', async (_case, state, label, variant) => {
    installDesktop(state);
    renderBadge();

    const trigger = await screen.findByRole('button', { name: `Folder sync: ${label}` });
    expect(trigger.textContent).toBe(label);
    expect(trigger).toBeVisible();
    expect(trigger.getAttribute('data-variant')).toBe(variant);
  });

  test('a folder still registering with the cloud reads as connecting and asks no one to sign in', async () => {
    installDesktop(
      withNotice(
        folderState(pausedBy(holdOf('access-unavailable', { cause: 'folder-sync-unregistered' }))),
      ),
    );
    renderBadge();

    const trigger = await screen.findByRole('button', { name: 'Folder sync: Connecting' });
    expect(trigger.textContent).toBe('');
    await userEvent.click(trigger);

    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe('Connecting');
    expect(popoverContent().textContent).not.toMatch(/sign in|unavailable/i);
  });
});

describe('a registering folder the cloud refused', () => {
  const notRegistered = { since: 1, detail: { cause: 'folder-sync-unregistered' } };
  const refused = { since: 2, detail: { cause: 'folder-sync-forbidden' } };

  test.each([
    ['registration first, as the sync process reports it', [notRegistered, refused]],
    ['refusal first', [refused, notRegistered]],
  ] as const)(
    'shows Paused on the indicator and the access problem in the popover (%s)',
    async (_order, causes) => {
      installDesktop(
        folderState(
          pausedBy({
            kind: 'access-unavailable',
            since: causes[0].since,
            detail: causes[0].detail,
            causes,
          }),
        ),
      );
      renderBadge();

      const trigger = await screen.findByRole('button', { name: 'Folder sync: Paused' });
      expect(trigger.textContent).toBe('Paused');
      await userEvent.click(trigger);

      expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
        'Paused · Access to this brain is unavailable',
      );
      expect(popoverContent().textContent).not.toMatch(/Connecting/);
    },
  );
});

describe('CloudFolderBadge alarms that come and go', () => {
  function useHeaderClock(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  async function readUnderHeaderClock(): Promise<void> {
    for (let flush = 0; flush < 20 && !cloudFolderStateIsRead(BRAIN_URL); flush += 1) {
      await act(async () => {});
    }
    expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true);
  }

  function header(): string | null {
    const trigger = screen.queryByTestId('cloud-folder-badge');
    if (trigger === null) return null;
    return `${trigger.getAttribute('aria-label')} [${trigger.textContent}]`;
  }

  test('stopping syncing passes through a paused folder and no folder with nothing in the header', async () => {
    useHeaderClock();
    const bridge = installDesktop(folderState());
    renderBadge();
    await readUnderHeaderClock();
    expect(header()).toBeNull();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState(pausedBy(holdOf('binding-disabled'))),
      }),
    );
    expect(header()).toBeNull();
    act(() => vi.advanceTimersByTime(73));
    expect(header()).toBeNull();
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
    expect(header()).toBeNull();
  });

  test('changing the folder passes through a paused folder and no folder with nothing in the header', async () => {
    useHeaderClock();
    const bridge = installDesktop(folderState());
    renderBadge();
    await readUnderHeaderClock();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState(pausedBy(holdOf('binding-disabled'))),
      }),
    );
    act(() => vi.advanceTimersByTime(40));
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: null }));
    act(() => vi.advanceTimersByTime(30));
    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ folder: '/Users/ada/Elsewhere', phase: 'starting' }),
      }),
    );
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));
    expect(header()).toBeNull();
  });

  test('a pause that stays shows its alarm once it has lasted, and going back to in sync hides it at once', async () => {
    useHeaderClock();
    const bridge = installDesktop(folderState());
    renderBadge();
    await readUnderHeaderClock();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState(pausedBy(holdOf('branch-mismatch'))),
      }),
    );
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS - 1));
    expect(header()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(header()).toBe('Folder sync: Paused [Paused]');

    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState() }));
    expect(header()).toBeNull();
  });

  test('a folder already not found when the window opens shows its alarm without waiting', async () => {
    useHeaderClock();
    installDesktop(folderState(pausedBy(holdOf('root-missing', { cause: 'absent' }))));
    renderBadge();
    await readUnderHeaderClock();

    expect(header()).toBe('Folder sync: Folder not found [Folder not found]');
  });

  test('a popover left open when the header hides stays closed when an alarm comes back', async () => {
    const bridge = installDesktop(
      folderState(pausedBy(holdOf('root-missing', { cause: 'absent' }))),
    );
    renderBadge();
    const trigger = await openBadge();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(popoverContent()).toBeVisible();

    useHeaderClock();
    act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState() }));
    expect(header()).toBeNull();
    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState(pausedBy(holdOf('branch-mismatch'))),
      }),
    );
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS));

    expect(header()).toBe('Folder sync: Paused [Paused]');
    expect(screen.getByTestId('cloud-folder-badge')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('cloud-folder-path')).toBeNull();
  });

  test('a wake that comes before the clock reaches the delay still shows the alarm', async () => {
    useHeaderClock();
    const bridge = installDesktop(folderState());
    renderBadge();
    await readUnderHeaderClock();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState(pausedBy(holdOf('branch-mismatch'))),
      }),
    );
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS - 1));
    vi.setSystemTime(Date.now() - 1);
    act(() => vi.advanceTimersByTime(1));
    act(() => vi.advanceTimersByTime(FOLDER_ATTENTION_DELAY_MS * 4));

    expect(header()).toBe('Folder sync: Paused [Paused]');
  });
});

describe('CloudFolderBadge popover', () => {
  test('a folder with a notice shows the folder, one status line, one sentence and two actions, with no lists', async () => {
    installDesktop(
      withNotice(
        folderState({
          lastSyncedAt: Date.now() - 5 * 60_000,
          activity: [
            activityRow({ id: 'routine', kind: 'reached-cloud' }),
            activityRow({ id: 'down', kind: 'downloaded' }),
          ],
        }),
      ),
    );
    renderBadge();
    await openBadge();

    const content = popoverContent();
    expect(within(content).getByText('Folder')).toBeVisible();
    expect(within(content).getByTestId('cloud-folder-path').textContent).toBe(FOLDER);
    expect(within(content).getByTestId('cloud-folder-path').getAttribute('title')).toBe(FOLDER);
    expect(within(content).getByTestId('cloud-folder-phase').textContent).toBe(
      'In sync · 5 minutes ago',
    );
    expect(within(content).getByTestId('cloud-folder-needs-you').textContent).toBe(
      '1 new notice about your files',
    );
    expect(
      within(content)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Open folder']);
    expect(
      within(content)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Folder settings']);
    expect(within(content).queryByRole('list')).toBeNull();
    expect(content.textContent).not.toMatch(/cloud sync|synced to cloud|history|Kept both/i);
  });

  test('files that need the person are named once: in the status line, or in the sentence under it', async () => {
    installDesktop(folderState({ ...pausedBy(holdOf('branch-mismatch')), stuck: [stuckDoc()] }));
    renderBadge();
    await openBadge();
    expect(screen.getByTestId('cloud-folder-phase').textContent).toBe(
      'Paused · A repository is on a different branch',
    );
    expect(screen.getByTestId('cloud-folder-needs-you').textContent).toBe('1 file needs you');
  });

  test('a possible lost edits notice is the sentence under the status line', async () => {
    const loss = activityRow({
      id: 'loss',
      path: '',
      kind: 'info',
      reason: 'unsaved-edits-may-be-lost',
      unseen: true,
    });
    installDesktop(folderState({ unseen: 1, activity: [loss] }));
    renderBadge();
    await openBadge();
    expect(screen.getByTestId('cloud-folder-needs-you').textContent).toBe(LOSS_COPY);
    expect(screen.queryByTestId('cloud-folder-loss-notice')).toBeNull();
    expect(screen.queryByRole('button', { name: /Dismiss/ })).toBeNull();
  });

  test.each([
    [folderState({ phase: 'starting' }), 'Starting'],
    [folderState({ phase: 'starting', progress: { done: 3, total: 12 } }), 'Checking 3 of 12'],
    [
      folderState({ phase: 'downloading', progress: { done: 3, total: 12 } }),
      'Downloading 3 of 12',
    ],
    [folderState({ phase: 'up-to-date' }), 'In sync'],
    [folderState({ phase: 'syncing', pending: 2 }), 'Syncing 2'],
    [
      folderState({ phase: 'offline', reachable: false }),
      "Offline. Changes sync when you're back online.",
    ],
    [
      folderState({
        phase: 'repairing',
        stuck: [stuckDoc({ owner: 'system', reason: 'internal', shape: null })],
      }),
      'Fixing 1 file',
    ],
    [
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc(),
          stuckDoc({ incidentId: 'incident-2', documentPath: 'notes/b.md', relPath: 'notes/b.md' }),
        ],
      }),
      '2 files need you',
    ],
    [folderState({ phase: 'error', lastError: 'host crashed' }), 'Folder sync stopped'],
  ])('the status line for %# reads "%s"', async (state, line) => {
    installDesktop(withNotice(state));
    renderBadge();
    const trigger = await openBadge();

    expect(trigger.getAttribute('data-phase')).toBe(state.phase);
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(line);
  });

  test('a folder still uploading keeps its count while a held file shows alongside', async () => {
    installDesktop(
      withNotice(
        folderState({
          phase: 'syncing',
          pending: 180,
          stuck: [
            stuckDoc({
              documentPath: 'over-cap.bin',
              relPath: 'over-cap.bin',
              reason: 'too-large',
              shape: null,
              detail: null,
            }),
          ],
        }),
      ),
    );
    renderBadge();
    const trigger = await openBadge();

    expect(trigger.getAttribute('data-phase')).toBe('syncing');
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      'Syncing 180 · 1 file needs you',
    );
    expect(screen.getByTestId('cloud-folder-needs-you').textContent).toBe(
      '1 new notice about your files',
    );
  });

  test.each([
    ['signed-out', 'Sign in to continue'],
    ['auth', 'Sign in to continue'],
    ['locked', 'Another OpenKnowledge process is using this folder'],
    ['cap', 'This brain has too many documents for a local folder'],
    ['disk-full', 'Free up disk space to continue'],
    ['host-too-old', 'Update OpenKnowledge to keep syncing this folder'],
    ['sync-state-outdated', 'This folder needs a fresh copy from the cloud'],
    ['sync-state-damaged', "This folder's sync records are damaged"],
  ] as const)('a %s pause says paused and why', async (pauseReason, copy) => {
    installDesktop(folderState({ phase: 'paused', pauseReason }));
    renderBadge();
    await openBadge();

    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(`Paused · ${copy}`);
  });

  test.each(['sync-state-outdated', 'sync-state-damaged'] as const)(
    'a %s pause links to the steps in folder settings',
    async (pauseReason) => {
      installDesktop(folderState({ phase: 'paused', pauseReason }));
      renderBadge();
      await openBadge();

      expect((await screen.findByTestId('cloud-folder-settings')).textContent).toBe(
        'Fix in folder settings',
      );
    },
  );

  test('a folder sync process that stopped unexpectedly says so, and nothing reads Paused', async () => {
    installDesktop(folderState({ phase: 'paused', pauseReason: 'crashed' }));
    renderBadge();

    const trigger = await screen.findByRole('button', { name: 'Folder sync: Folder sync stopped' });
    expect(trigger.textContent).toBe('Folder sync stopped');
    expect(trigger.getAttribute('data-variant')).toBe('destructive');
    await userEvent.click(trigger);

    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      'Folder sync stopped unexpectedly',
    );
    expect(popoverContent().textContent).not.toMatch(/paused/i);
    expect(screen.queryByRole('button', { name: 'Restart folder sync' })).toBeNull();
  });

  test.each([
    [
      'missing',
      holdOf('root-missing', { cause: 'absent' }),
      'Folder not found',
      "When OpenKnowledge last looked, this brain's folder wasn't at this location. It may have been moved, renamed or deleted, its drive may not be connected, or a different folder may be there now. Nothing syncs, and nothing is deleted in the cloud.",
    ],
    [
      'unreadable',
      holdOf('root-missing', { cause: 'unreadable' }),
      "Folder can't be read",
      "When OpenKnowledge last looked, it couldn't read this folder. Nothing syncs, and nothing is deleted in the cloud. Check its permissions or reconnect its drive.",
    ],
    [
      'replaced',
      holdOf('root-replaced'),
      'Folder was replaced',
      'When OpenKnowledge last looked, a different folder was at this location. Nothing syncs, and nothing is deleted in the cloud, until you choose what to do.',
    ],
  ])(
    'a %s folder explains itself and sends the person to folder settings, offering no Open folder',
    async (_cause, hold, label, explanation) => {
      const bridge = installDesktop(
        folderState({ ...pausedBy(hold), automaticRecovery: 'unsupported-provider' }),
      );
      const { router } = renderBadge();
      await openBadge();

      const block = await screen.findByTestId('cloud-folder-not-found');
      expect(within(block).getByTestId('cloud-folder-phase').textContent).toBe(label);
      expect(within(block).getByText(explanation)).toBeVisible();
      const content = popoverContent();
      expect(within(content).queryByRole('button', { name: 'Open folder' })).toBeNull();
      expect(within(content).queryByTestId('cloud-folder-needs-you')).toBeNull();
      expect(
        within(content)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['Fix in folder settings']);

      await userEvent.click(within(block).getByRole('link', { name: 'Fix in folder settings' }));
      await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
      expect(bridge.changeFolder).not.toHaveBeenCalled();
      expect(bridge.unbindFolder).not.toHaveBeenCalled();
    },
  );

  test('a folder reported missing by an older background process gets the same explanation', async () => {
    installDesktop(folderState({ phase: 'paused', pauseReason: 'folder-missing' }));
    renderBadge();
    await openBadge();

    const block = await screen.findByTestId('cloud-folder-not-found');
    expect(within(block).getByTestId('cloud-folder-phase').textContent).toBe('Folder not found');
    expect(within(block).getByRole('link', { name: 'Fix in folder settings' })).toBeVisible();
  });
});

describe('CloudFolderBadge trigger', () => {
  test('shows its status in a tooltip on hover', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc(),
          stuckDoc({ incidentId: 'incident-2', documentPath: 'notes/b.md', relPath: 'notes/b.md' }),
        ],
      }),
    );
    renderBadge();

    await userEvent.hover(await screen.findByTestId('cloud-folder-badge'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toBe('Folder sync: Needs attention');
  });

  test.each([
    ['up-to-date with a notice', withNotice(folderState({ phase: 'up-to-date' }))],
    ['needs-attention', folderState(NEEDS_ATTENTION)],
  ] as const)('a %s trigger is marked open while its popover is open', async (_phase, state) => {
    installDesktop(state);
    renderBadge();
    const trigger = await openBadge();

    await screen.findByTestId('cloud-folder-phase');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(trigger).toHaveAttribute('data-popup-open');
  });
});

describe('CloudFolderBadge folder actions', () => {
  test('opening the folder asks the host, and a missing folder is reported', async () => {
    const bridge = installDesktop(folderState(NEEDS_ATTENTION));
    renderBadge();
    await openBadge();

    await userEvent.click(await screen.findByTestId('cloud-folder-open'));
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    bridge.openFolder.mockResolvedValue({ ok: false, reason: 'folder-missing' });
    await userEvent.click(await screen.findByTestId('cloud-folder-open'));

    const error = await screen.findByRole('alert');
    expect(error).toHaveAttribute('data-testid', 'cloud-folder-open-error');
    expect(error.textContent).toBe('Folder not found');
  });

  test('the popover is a dialog named for folder sync', async () => {
    installDesktop(folderState(NEEDS_ATTENTION));
    renderBadge();
    await openBadge();

    expect(await screen.findByRole('dialog', { name: 'Folder sync' })).toBeVisible();
  });

  test.each([
    [
      'files that need a person',
      folderState({ ...NEEDS_ATTENTION, automaticRecovery: 'unsupported-provider' }),
    ],
    ['a stopped host', folderState({ phase: 'error', lastError: 'host crashed' })],
    ['a notice', withNotice(folderState({ automaticRecovery: 'unsupported-provider' }))],
    [
      'a pause the folder keeps retrying',
      folderState({
        phase: 'paused',
        pauseReason: 'locked',
        startRetry: 'waiting',
        restartable: false,
      }),
    ],
  ])(
    'with %s, the popover offers only Open folder and Folder settings; every fix lives in settings',
    async (_case, state) => {
      installDesktop(state);
      renderBadge();
      await openBadge();

      const content = popoverContent();
      expect(
        within(content)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual(['Open folder']);
      expect(
        within(content)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['Folder settings']);
      for (const gone of [
        'cloud-folder-safety',
        'cloud-folder-stuck',
        'cloud-folder-notices',
        'cloud-folder-loss-notices',
        'cloud-folder-repair',
        'cloud-folder-retry',
        'cloud-folder-retrying-hint',
        'cloud-folder-outdated-host',
        'cloud-folder-command-error',
      ]) {
        expect(within(content).queryByTestId(gone)).toBeNull();
      }
      expect(content.textContent).not.toContain('host crashed');
    },
  );

  test('a loss notice that arrives is announced, shows the quiet icon and describes it, and both go once it is dismissed', async () => {
    const bridge = installDesktop(folderState());
    renderBadge();
    await badgeAfterRead();
    const announcement = screen.getByTestId('cloud-folder-loss-announcement');
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.textContent).toBe('');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();

    const loss = activityRow({
      id: 'a0',
      path: '',
      kind: 'info',
      at: Date.now() - 60_000,
      reason: 'unsaved-edits-may-be-lost',
      unseen: true,
    });
    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ unseen: 1, activity: [loss] }) });
    });

    expect(screen.getByTestId('cloud-folder-loss-announcement')).toBe(announcement);
    expect(announcement.textContent).toBe(LOSS_COPY);
    const trigger = await screen.findByTestId('cloud-folder-badge');
    expect(trigger.getAttribute('aria-describedby')).toBe(announcement.id);
    expect(screen.queryByTestId('cloud-folder-loss-notice')).toBeNull();

    act(() => {
      bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ unseen: 0, activity: [] }) });
    });
    expect(announcement.textContent).toBe('');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('Folder settings opens the Folder sync page in settings', async () => {
    installDesktop(folderState(NEEDS_ATTENTION));
    const { router } = renderBadge();
    await openBadge();

    const link = await screen.findByRole('link', { name: 'Folder settings' });
    await userEvent.click(link);
    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
  });

  test('a host state event updates the badge in place', async () => {
    const bridge = installDesktop(withNotice(folderState({ phase: 'starting' })));
    renderBadge();
    const trigger = await openBadge();
    expect(trigger.getAttribute('data-phase')).toBe('starting');
    expect(trigger.getAttribute('aria-label')).toBe('Folder sync: Starting');

    bridge.emit({
      projectUrl: BRAIN_URL,
      state: withNotice(folderState({ phase: 'syncing', pending: 4 })),
    });

    await waitFor(() => {
      expect(trigger.getAttribute('data-phase')).toBe('syncing');
    });
    expect(trigger.getAttribute('aria-label')).toBe('Folder sync: Syncing');
    expect(screen.getByTestId('cloud-folder-phase').textContent).toBe('Syncing 4');
  });
});

describe('CloudFolderBadge informational toasts', () => {
  test('a newly pushed info row toasts once and Show opens Folder sync settings, where it is listed', async () => {
    renderWithI18n(<BaseToaster />);
    const bridge = installDesktop(folderState());
    const { router } = renderBadge();
    await badgeAfterRead();

    const row = activityRow({
      id: 'info-1',
      path: 'notes/today.md',
      kind: 'info',
      reason: 'delete-lost-to-edit',
      unseen: true,
    });
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ unseen: 1, activity: [row] }) });
    bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ unseen: 1, activity: [row] }) });

    const notice = within(await screen.findByRole('region', { name: 'Notifications' }));
    expect(
      await notice.findByText(
        "notes/today.md didn't delete: it changed in the cloud after your last sync, so your copy is back.",
      ),
    ).toBeVisible();
    expect(shownNotices()).toHaveLength(1);
    await userEvent.click(notice.getByRole('button', { name: 'Show' }));

    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    expect(
      (await screen.findByRole('list', { name: 'Folder sync notices' })).textContent,
    ).toContain('Brought back notes/today.md');
  });

  test('a collision toast names the new file', async () => {
    renderWithI18n(<BaseToaster />);
    const bridge = installDesktop(folderState());
    renderBadge();
    await badgeAfterRead();

    bridge.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        unseen: 1,
        activity: [
          activityRow({
            id: 'info-2',
            path: 'notes/plan.md',
            kind: 'info',
            reason: 'create-collision-suffixed',
            detail: 'notes/plan (local).md',
            unseen: true,
          }),
        ],
      }),
    });

    const notice = within(await screen.findByRole('region', { name: 'Notifications' }));
    expect(
      await notice.findByText(
        'Your new notes/plan.md is now notes/plan (local).md: the cloud already had a notes/plan.md.',
      ),
    ).toBeVisible();
    expect(shownNotices()).toHaveLength(1);
  });

  test('rows already present when the badge seeds do not toast', async () => {
    renderWithI18n(<BaseToaster />);
    const id = toast.show({ title: 'Known folder notice', tone: 'info' });
    await waitFor(() =>
      expect(shownNotices().map(({ title }) => title)).toEqual(['Known folder notice']),
    );
    act(() => toast.clear(id));
    installDesktop(
      folderState({
        unseen: 1,
        activity: [
          activityRow({ id: 'seeded', kind: 'info', reason: 'delete-lost-to-edit', unseen: true }),
        ],
      }),
    );
    renderBadge();
    await screen.findByTestId('cloud-folder-badge');

    await waitFor(() => {
      expect(screen.queryByTestId('folder-link-unseen')).not.toBeNull();
    });
    expect(shownNotices()).toEqual([]);
  });
});

import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderActivityRow,
  CloudFolderSafety,
  CloudFolderSafetyCommandResult,
  CloudFolderState,
  CloudFolderStateEvent,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { WindowViewSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';

const toastCalls = vi.hoisted(() => [] as { text: string }[]);

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (typeof notice.title === 'string') toastCalls.push({ text: notice.title });
        return actual.toast.show(notice);
      },
    },
  };
});

import { toast } from '@/lib/toast';
import { _resetAppliedWindowView, noteAppliedReport } from './applied-window-report';
import {
  _resetCloudFolderState,
  approveCloudFolderReview,
  cloudFolderBindFailureCopy,
  cloudFolderBridgeAvailable,
  cloudFolderCommandFailureCopy,
  cloudFolderStateIsRead,
  confirmCloudFolderReplacement,
  fetchCloudFolderConflict,
  fetchCloudFolderSafety,
  getCloudFolderState,
  markCloudFolderSeen,
  openCloudFolder,
  reconnectCloudFolder,
  refreshCloudFolderReview,
  repairCloudFolder,
  repairCloudFolderDoc,
  requestCloudFolderOpen,
  resolveCloudFolderDoc,
  retryCloudFolder,
  retryCloudFolderDoc,
  subscribeCloudFolderState,
} from './cloud-folder-state';
import { cloudFolderStuckReasonCopy } from './cloud-folder-stuck-copy';

const BRAIN_URL = 'https://ok.example.com/projects/11111111-1111-4111-8111-111111111111';

function folderState(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Documents/Notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

interface Harness {
  emit: (event: CloudFolderStateEvent) => void;
  unsubscribeBridge: ReturnType<typeof vi.fn>;
  getFolderState: ReturnType<typeof vi.fn>;
  openFolder: ReturnType<typeof vi.fn>;
  retryFolderDoc: ReturnType<typeof vi.fn>;
  repairFolderDoc: ReturnType<typeof vi.fn>;
  resolveFolderDoc: ReturnType<typeof vi.fn>;
  folderConflictContent: ReturnType<typeof vi.fn>;
  repairFolder: ReturnType<typeof vi.fn>;
  retryFolder: ReturnType<typeof vi.fn>;
  markFolderSeen: ReturnType<typeof vi.fn>;
}

function installBridge(
  seedState: CloudFolderState | null,
  options: { getFolderState?: unknown; windowKind?: OkDesktopBridge['windowKind'] } = {},
): Harness {
  const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
  const unsubscribeBridge = vi.fn(() => {
    bridgeListeners.clear();
  });
  const getFolderState = vi.fn(async () => seedState);
  const openFolder = vi.fn(async () => ({ ok: true as const }));
  const ok = async () => ({ ok: true as const });
  const retryFolderDoc = vi.fn(ok);
  const repairFolderDoc = vi.fn(ok);
  const resolveFolderDoc = vi.fn(ok);
  const folderConflictContent = vi.fn(async () => null);
  const repairFolder = vi.fn(ok);
  const retryFolder = vi.fn(async () => {});
  const markFolderSeen = vi.fn(async () => {});
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      okDesktop: {
        windowKind: options.windowKind,
        cloud: {
          openFolder,
          getFolderState: 'getFolderState' in options ? options.getFolderState : getFolderState,
          onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
            bridgeListeners.add(listener);
            return unsubscribeBridge;
          },
          retryFolderDoc,
          repairFolderDoc,
          resolveFolderDoc,
          folderConflictContent,
          repairFolder,
          retryFolder,
          markFolderSeen,
        },
      },
    },
  });
  return {
    emit: (event) => {
      for (const listener of bridgeListeners) listener(event);
    },
    unsubscribeBridge,
    getFolderState,
    openFolder,
    retryFolderDoc,
    repairFolderDoc,
    resolveFolderDoc,
    folderConflictContent,
    repairFolder,
    retryFolder,
    markFolderSeen,
  };
}

const RETURN_SERVER = 'https://ok.example.com';
const RETURN_BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const RETURN_BRAIN_URL = cloudBrainBaseUrl(RETURN_SERVER, RETURN_BRAIN_ID);

async function returnWithPendingRead(
  linked: CloudFolderState,
): Promise<PromiseWithResolvers<CloudFolderState | null>> {
  const view = WindowViewSchema.parse({
    kind: 'brain',
    brain: {
      host: 'cloud',
      account: { server: RETURN_SERVER, accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: RETURN_BRAIN_ID,
    },
    name: 'Notes',
  });
  const { getFolderState } = installBridge(linked, { windowKind: 'main' });
  onTestFinished(_resetAppliedWindowView);
  noteAppliedReport(view);
  const leave = subscribeCloudFolderState(RETURN_BRAIN_URL, () => {});
  await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toEqual(linked);
  leave();
  noteAppliedReport({ kind: 'home', place: { host: 'device' } });

  const reply = Promise.withResolvers<CloudFolderState | null>();
  onTestFinished(() => reply.resolve(null));
  getFolderState.mockClear();
  getFolderState.mockReturnValue(reply.promise);
  onTestFinished(subscribeCloudFolderState(RETURN_BRAIN_URL, () => {}));
  noteAppliedReport(view);
  await expect.poll(() => getFolderState.mock.lastCall).toEqual([{ projectUrl: RETURN_BRAIN_URL }]);
  return reply;
}

afterEach(() => {
  toast.clearAll();
  toastCalls.length = 0;
  _resetCloudFolderState();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

describe('cloud folder store', () => {
  test('reports whether the desktop bridge exposes the folder surface', () => {
    expect(cloudFolderBridgeAvailable()).toBe(false);
    installBridge(null);
    expect(cloudFolderBridgeAvailable()).toBe(true);
  });

  test('a fresh key reads as loading until the seed resolves', async () => {
    const harness = installBridge(folderState());
    expect(getCloudFolderState(BRAIN_URL)).toBeUndefined();

    const changes: number[] = [];
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => changes.push(1));
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getFolderState).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    expect(getCloudFolderState(BRAIN_URL)?.phase).toBe('up-to-date');
    expect(changes.length).toBeGreaterThan(0);
    unsubscribe();
  });

  test('a bridge event supersedes a slower seed and later updates the snapshot', async () => {
    const harness = installBridge(folderState({ phase: 'starting' }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});

    harness.emit({ projectUrl: BRAIN_URL, state: folderState({ phase: 'syncing' }) });
    await Promise.resolve();
    await Promise.resolve();

    expect(getCloudFolderState(BRAIN_URL)?.phase).toBe('syncing');

    harness.emit({ projectUrl: BRAIN_URL, state: null });
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    unsubscribe();
  });

  test('a desktop unlink event that lands before an older linked reply keeps the folder unlinked', async () => {
    const reply = Promise.withResolvers<CloudFolderState | null>();
    onTestFinished(() => reply.resolve(null));
    const getFolderState = vi.fn(() => reply.promise);
    const harness = installBridge(null, { getFolderState });
    onTestFinished(subscribeCloudFolderState(BRAIN_URL, () => {}));
    expect(getFolderState).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    harness.emit({ projectUrl: BRAIN_URL, state: null });
    reply.resolve(folderState());
    await reply.promise;

    expect({
      state: getCloudFolderState(BRAIN_URL),
      read: cloudFolderStateIsRead(BRAIN_URL),
    }).toEqual({ state: null, read: true });
  });

  test('dropping the last subscriber detaches the bridge and stops notifying', async () => {
    const harness = installBridge(folderState());
    const changes: string[] = [];
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => changes.push('change'));
    await Promise.resolve();
    await Promise.resolve();

    unsubscribe();
    expect(harness.unsubscribeBridge).toHaveBeenCalledTimes(1);

    const before = changes.length;
    harness.emit({ projectUrl: BRAIN_URL, state: folderState({ phase: 'error' }) });
    expect(changes.length).toBe(before);
  });

  test('resubscribing after a detach re-seeds from the bridge', async () => {
    const harness = installBridge(folderState({ phase: 'up-to-date' }));
    subscribeCloudFolderState(BRAIN_URL, () => {})();
    harness.getFolderState.mockImplementation(async () =>
      folderState({ phase: 'needs-attention' }),
    );

    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.getFolderState).toHaveBeenCalledTimes(2);
    expect(getCloudFolderState(BRAIN_URL)?.phase).toBe('needs-attention');
    unsubscribe();
  });

  test('a desktop unlink answered after activity was marked seen on return replaces the shown folder and notifies', async () => {
    const server = 'https://ok.example.com';
    const brainId = '11111111-1111-4111-8111-111111111111';
    const projectUrl = cloudBrainBaseUrl(server, brainId);
    const view = WindowViewSchema.parse({
      kind: 'brain',
      brain: {
        host: 'cloud',
        account: { server, accountId: 'usr_ada' },
        workspaceId: 'workspace',
        brainId,
      },
      name: 'Notes',
    });
    const linked = folderState({
      projectUrl,
      unseen: 1,
      activity: [
        {
          id: 'collision',
          kind: 'info',
          path: 'notes/a.md',
          at: 1_700_000_000_000,
          detail: 'notes/a-copy.md',
          reason: 'create-collision-suffixed',
          unseen: true,
        },
      ],
    });
    const { getFolderState } = installBridge(linked, { windowKind: 'main' });
    onTestFinished(_resetAppliedWindowView);
    noteAppliedReport(view);
    const leave = subscribeCloudFolderState(projectUrl, () => {});
    await expect.poll(() => getCloudFolderState(projectUrl)).toEqual(linked);
    leave();
    noteAppliedReport({ kind: 'home', place: { host: 'device' } });

    const reply = Promise.withResolvers<CloudFolderState | null>();
    onTestFinished(() => reply.resolve(null));
    getFolderState.mockClear();
    getFolderState.mockReturnValue(reply.promise);
    const notified: { state: CloudFolderState | null | undefined; read: boolean }[] = [];
    onTestFinished(
      subscribeCloudFolderState(projectUrl, () =>
        notified.push({
          state: getCloudFolderState(projectUrl),
          read: cloudFolderStateIsRead(projectUrl),
        }),
      ),
    );
    noteAppliedReport(view);
    await expect.poll(() => getFolderState.mock.lastCall).toEqual([{ projectUrl }]);
    await markCloudFolderSeen(projectUrl);
    expect(getCloudFolderState(projectUrl)).toMatchObject({ folder: linked.folder, unseen: 0 });
    const notifiedBeforeReply = notified.length;

    reply.resolve(null);
    await expect.poll(() => getCloudFolderState(projectUrl)).toBeNull();
    expect({
      state: getCloudFolderState(projectUrl),
      notifiedAfterReply: notified.slice(notifiedBeforeReply).at(-1),
    }).toEqual({ state: null, notifiedAfterReply: { state: null, read: true } });
  });

  test('activity marked seen while the return read is pending stays seen when the still-linked answer lands', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      unseen: 1,
      activity: [
        {
          id: 'collision',
          kind: 'info',
          path: 'notes/a.md',
          at: 1_700_000_000_000,
          detail: 'notes/a-copy.md',
          reason: 'create-collision-suffixed',
          unseen: true,
        },
      ],
    });
    const reply = await returnWithPendingRead(linked);
    await markCloudFolderSeen(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.unseen).toBe(0);
    let notified = 0;
    onTestFinished(
      subscribeCloudFolderState(RETURN_BRAIN_URL, () => {
        notified += 1;
      }),
    );

    reply.resolve(linked);
    await expect.poll(() => notified).toBe(1);
    const state = getCloudFolderState(RETURN_BRAIN_URL);
    expect({
      unseen: state?.unseen,
      activity: state?.activity.map(({ id, unseen }) => ({ id, unseen })),
    }).toEqual({ unseen: 0, activity: [{ id: 'collision', unseen: false }] });
  });

  test('a newer safety generation a command returned while the return read is pending survives the still-linked answer', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      phase: 'paused',
      safety: safety(4, ['root-missing']),
    });
    const reply = await returnWithPendingRead(linked);
    withSafetyBridge(async () => ({ ok: true, status: safety(5, []) }));
    await fetchCloudFolderSafety(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.safety).toEqual(safety(5, []));
    let notified = 0;
    onTestFinished(
      subscribeCloudFolderState(RETURN_BRAIN_URL, () => {
        notified += 1;
      }),
    );

    reply.resolve(linked);
    await expect.poll(() => notified).toBe(1);
    expect(getCloudFolderState(RETURN_BRAIN_URL)?.safety).toEqual(safety(5, []));
  });

  test('a different folder link answered after activity was marked seen on return replaces the shown folder', async () => {
    const linked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      safety: safety(4, []),
      unseen: 1,
      activity: [
        {
          id: 'collision',
          kind: 'info',
          path: 'notes/a.md',
          at: 1_700_000_000_000,
          detail: 'notes/a-copy.md',
          reason: 'create-collision-suffixed',
          unseen: true,
        },
      ],
    });
    const relinked = folderState({
      projectUrl: RETURN_BRAIN_URL,
      folder: '/Users/ada/Documents/Notes 2',
      safety: { ...safety(1, []), bindingId: 'binding-2' },
    });
    const reply = await returnWithPendingRead(linked);
    await markCloudFolderSeen(RETURN_BRAIN_URL);
    expect(getCloudFolderState(RETURN_BRAIN_URL)).toMatchObject({
      folder: linked.folder,
      unseen: 0,
    });

    reply.resolve(relinked);
    await expect.poll(() => getCloudFolderState(RETURN_BRAIN_URL)).toEqual(relinked);
  });

  test('a missing getFolderState resolves the key to no binding', async () => {
    installBridge(null, { getFolderState: undefined });
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    unsubscribe();
  });

  test('a rejected seed resolves the key to no binding', async () => {
    const harness = installBridge(null);
    harness.getFolderState.mockRejectedValue(new Error('offline'));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(getCloudFolderState(BRAIN_URL)).toBeNull();
    unsubscribe();
  });

  test('a null brain never touches the bridge', () => {
    const harness = installBridge(folderState());
    expect(getCloudFolderState(null)).toBeNull();
    expect(harness.getFolderState).not.toHaveBeenCalled();
  });

  test('opening the folder without a bridge reports an error result', async () => {
    expect(await openCloudFolder(BRAIN_URL)).toEqual({ ok: false, reason: 'error' });
    const harness = installBridge(null);
    harness.openFolder.mockRejectedValue(new Error('no such folder'));
    expect(await openCloudFolder(BRAIN_URL)).toEqual({ ok: false, reason: 'error' });
  });
});

describe('cloud folder commands', () => {
  test('path refusals explain both sync inclusion and folder containment', () => {
    const message =
      "Couldn't sync this path. Check that it's included in sync and stays inside the folder.";
    expect.soft(cloudFolderCommandFailureCopy('path-refused'), 'command copy').toBe(message);
    expect.soft(cloudFolderStuckReasonCopy('path-refused', null), 'stuck copy').toBe(message);
  });

  test('each command forwards to its bridge method', async () => {
    const harness = installBridge(folderState());

    expect(await retryCloudFolderDoc(BRAIN_URL, 'notes/a.md')).toEqual({ ok: true });
    expect(harness.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });

    expect(await repairCloudFolderDoc(BRAIN_URL, 'notes/a.md')).toEqual({ ok: true });
    expect(harness.repairFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });

    expect(await resolveCloudFolderDoc(BRAIN_URL, 'notes/a.md', { strategy: 'both' })).toEqual({
      ok: true,
    });
    expect(harness.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
      resolution: { strategy: 'both' },
    });
    expect(Object.keys(harness.resolveFolderDoc.mock.calls[0]?.[0] ?? {})).not.toContain(
      'revision',
    );

    expect(
      await resolveCloudFolderDoc(BRAIN_URL, 'notes/a.md', { strategy: 'mine' }, 'rev-9'),
    ).toEqual({ ok: true });
    expect(harness.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
      resolution: { strategy: 'mine' },
      revision: 'rev-9',
    });

    expect(await repairCloudFolder(BRAIN_URL)).toEqual({ ok: true });
    expect(harness.repairFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    await retryCloudFolder(BRAIN_URL);
    expect(harness.retryFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });

    expect(await fetchCloudFolderConflict(BRAIN_URL, 'notes/a.md')).toBeNull();
    expect(harness.folderConflictContent).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/a.md',
    });
  });

  test('a throwing command surfaces the error message', async () => {
    const harness = installBridge(folderState());
    harness.repairFolder.mockRejectedValue(new Error('host is gone'));

    expect(await repairCloudFolder(BRAIN_URL)).toEqual({
      ok: false,
      reason: 'error',
      message: 'host is gone',
    });
  });

  test('a bridge with no command surface reports unavailable and stays quiet', async () => {
    expect(await retryCloudFolderDoc(BRAIN_URL, 'notes/a')).toEqual({
      ok: false,
      reason: 'error',
      message: 'desktop-bridge-unavailable',
    });
    expect(await fetchCloudFolderConflict(BRAIN_URL, 'notes/a')).toBeNull();
    await retryCloudFolder(BRAIN_URL);
    await markCloudFolderSeen(BRAIN_URL);
  });

  test('marking seen clears the unseen counter before the host answers', async () => {
    const harness = installBridge(
      folderState({
        unseen: 2,
        activity: [
          {
            id: 'row-1',
            path: 'notes/a.md',
            kind: 'info',
            at: 1_700_000_000_000,
            detail: null,
            reason: 'delete-lost-to-edit',
            unseen: true,
          },
        ],
      }),
    );
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    await markCloudFolderSeen(BRAIN_URL);

    expect(getCloudFolderState(BRAIN_URL)?.unseen).toBe(0);
    expect(getCloudFolderState(BRAIN_URL)?.activity[0]?.unseen).toBe(false);
    expect(harness.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    unsubscribe();
  });

  test('marking seen leaves a possible loss of unsaved edits unseen and counted', async () => {
    installBridge(
      folderState({
        unseen: 2,
        activity: [
          {
            id: 'row-2',
            path: 'notes/a.md',
            kind: 'info',
            at: 1_700_000_000_001,
            detail: null,
            reason: 'delete-lost-to-edit',
            unseen: true,
          },
          {
            id: 'row-1',
            path: '',
            kind: 'info',
            at: 1_700_000_000_000,
            detail: null,
            reason: 'unsaved-edits-may-be-lost',
            unseen: true,
          },
        ],
      }),
    );
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    await markCloudFolderSeen(BRAIN_URL);

    expect(getCloudFolderState(BRAIN_URL)?.unseen).toBe(1);
    expect(getCloudFolderState(BRAIN_URL)?.activity.map((row) => row.unseen)).toEqual([
      false,
      true,
    ]);
    unsubscribe();
  });

  test.each([
    {
      reason: 'delete-lost-to-edit',
      explanation:
        "notes/a.md didn't delete: it changed in the cloud after your last sync, so your copy is back.",
    },
    {
      reason: 'link-delete-lost-to-change',
      explanation:
        "notes/a.md didn't delete: this link's target changed in the cloud since your last sync, so it's back with the new target.",
    },
  ] as const)(
    'two $reason rows for one path inside the coalesce window explain the restoration once',
    async ({ reason, explanation }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      vi.setSystemTime(1_700_000_000_000);
      const harness = installBridge(folderState());
      const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
      await Promise.resolve();
      await Promise.resolve();

      const infoRow = (id: string): CloudFolderActivityRow => ({
        id,
        path: 'notes/a.md',
        kind: 'info',
        at: 1_700_000_000_000,
        detail: null,
        reason,
        unseen: true,
      });

      harness.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ unseen: 1, activity: [infoRow('row-1')] }),
      });
      harness.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ unseen: 2, activity: [infoRow('row-2'), infoRow('row-1')] }),
      });

      expect(toastCalls.length).toBe(1);
      expect(toastCalls[0]?.text).toBe(explanation);
      unsubscribe();
    },
  );

  test('a collision notice toasts the destination path the host sent', async () => {
    const harness = installBridge(folderState());
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    harness.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        unseen: 1,
        activity: [
          {
            id: 'collision-1',
            path: 'notes/plan.md',
            kind: 'info',
            at: 1_700_000_000_000,
            detail: 'notes/plan (local).md',
            reason: 'create-collision-suffixed',
            unseen: true,
          },
        ],
      }),
    });

    expect(toastCalls.length).toBe(1);
    expect(toastCalls[0]?.text).toBe(
      'Your new notes/plan.md is now notes/plan (local).md: the cloud already had a notes/plan.md.',
    );
    unsubscribe();
  });

  test('a link delete the cloud refused toasts that the link is back', async () => {
    const harness = installBridge(folderState());
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    harness.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        unseen: 1,
        activity: [
          {
            id: 'link-delete-1',
            path: '.claude/skills/pdf',
            kind: 'info',
            at: 1_700_000_000_000,
            detail: null,
            reason: 'link-delete-refused',
            unseen: true,
          },
        ],
      }),
    });

    expect(toastCalls.map((call) => call.text)).toEqual([
      ".claude/skills/pdf didn't delete: this account can't delete it from this brain, so it's back.",
    ]);
    unsubscribe();
  });

  test('a link delete refused because the workspace is read-only toasts that the workspace is read-only', async () => {
    const harness = installBridge(folderState());
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();

    harness.emit({
      projectUrl: BRAIN_URL,
      state: folderState({
        unseen: 1,
        activity: [
          {
            id: 'link-delete-2',
            path: '.claude/skills/pdf',
            kind: 'info',
            at: 1_700_000_000_000,
            detail: null,
            reason: 'link-delete-workspace-read-only',
            unseen: true,
          },
        ],
      }),
    });

    expect(toastCalls.map((call) => call.text)).toEqual([
      ".claude/skills/pdf didn't delete: this workspace is read-only, so it's back.",
    ]);
    unsubscribe();
  });

  test.each([[null], ['']] as const)(
    'a collision notice with no destination path stays quiet for %p',
    async (detail) => {
      const harness = installBridge(folderState());
      const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
      await Promise.resolve();
      await Promise.resolve();

      harness.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          unseen: 1,
          activity: [
            {
              id: 'collision-blank',
              path: 'notes/plan.md',
              kind: 'info',
              at: 1_700_000_000_000,
              detail,
              reason: 'create-collision-suffixed',
              unseen: true,
            },
          ],
        }),
      });

      expect(toastCalls).toEqual([]);
      unsubscribe();
    },
  );

  test('an open request notifies subscribers', () => {
    installBridge(folderState());
    let notifications = 0;
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {
      notifications += 1;
    });
    const before = notifications;

    requestCloudFolderOpen(BRAIN_URL);

    expect(notifications).toBeGreaterThan(before);
    unsubscribe();
  });
});

function safety(generation: number, kinds: readonly string[]): CloudFolderSafety {
  return {
    bindingId: 'binding-1',
    generation,
    phase: kinds.length > 0 ? 'paused' : 'ready',
    holds: kinds.map((kind) => ({ kind, since: 1, detail: {} })),
    rescanRequired: false,
  };
}

function withSafetyBridge(answer: (input: unknown) => Promise<CloudFolderSafetyCommandResult>) {
  const calls = {
    folderSafetyStatus: vi.fn(answer),
    reconnectFolder: vi.fn(answer),
    confirmFolderReplacement: vi.fn(answer),
  };
  const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
    .cloud;
  Object.assign(cloud, calls);
  return calls;
}

describe('folder safety commands', () => {
  test('each command forwards the binding id and generation and adopts the status it returns', async () => {
    installBridge(folderState({ phase: 'paused', safety: safety(3, ['root-missing']) }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const calls = withSafetyBridge(async () => ({ ok: true, status: safety(4, []) }));
    const expect3 = { bindingId: 'binding-1', generation: 3 };

    await reconnectCloudFolder(BRAIN_URL, expect3);
    await confirmCloudFolderReplacement(BRAIN_URL, expect3);
    await fetchCloudFolderSafety(BRAIN_URL);

    expect(calls.reconnectFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL, ...expect3 });
    expect(calls.confirmFolderReplacement).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      ...expect3,
    });
    expect(calls.folderSafetyStatus).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(4, []));
    unsubscribe();
  });

  test('an answer older than the status already shown does not replace it', async () => {
    installBridge(folderState({ phase: 'paused', safety: safety(9, ['branch-mismatch']) }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    withSafetyBridge(async () => ({
      ok: false,
      reason: 'stale',
      message: 'stale',
      status: safety(8, ['root-missing']),
    }));

    const result = await reconnectCloudFolder(BRAIN_URL, {
      bindingId: 'binding-1',
      generation: 8,
    });

    expect(result.ok).toBe(false);
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(9, ['branch-mismatch']));
    withSafetyBridge(async () => ({ ok: true, status: safety(10, []) }));
    await fetchCloudFolderSafety(BRAIN_URL);
    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual(safety(10, []));
    unsubscribe();
  });

  test('a throwing safety command reports busy with the error and keeps the status', async () => {
    installBridge(folderState({ safety: safety(2, ['root-missing']) }));
    withSafetyBridge(async () => {
      throw new Error('host went away');
    });
    expect(
      await reconnectCloudFolder(BRAIN_URL, { bindingId: 'binding-1', generation: 2 }),
    ).toEqual({ ok: false, reason: 'busy', message: 'host went away', status: null });
  });

  test('a stale branch selection asks for a fresh choice', () => {
    expect(
      cloudFolderBindFailureCopy({ reason: 'branch-selection-stale', message: 'host text' }),
    ).toBe('The branches changed. Try again to choose branches.');
  });

  test('a setup refused for its Git repositories has its own copy', () => {
    expect(
      cloudFolderBindFailureCopy({ reason: 'branches-blocked', message: 'host text' }),
    ).toContain('a Git repository in that folder needs attention first');
  });
});

describe('review and staging commands', () => {
  const OUTCOMES = { applied: 2, refused: 1, checking: 0, notAttempted: 3, interrupted: true };

  test('a review answer without the event projection keeps the outcomes and review already shown', async () => {
    const shown = {
      ...safety(3, ['bulk-review-required']),
      outcomes: OUTCOMES,
      pendingOutcomeCount: 0,
    };
    installBridge(folderState({ phase: 'paused', safety: shown }));
    const unsubscribe = subscribeCloudFolderState(BRAIN_URL, () => {});
    await Promise.resolve();
    await Promise.resolve();
    const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
      .cloud;
    cloud.folderReviewRefresh = vi.fn(async () => ({
      ok: true,
      status: safety(4, ['bulk-review-required']),
      review: null,
    }));

    await refreshCloudFolderReview(BRAIN_URL, { bindingId: 'binding-1', generation: 3 });

    expect(getCloudFolderState(BRAIN_URL)?.safety).toEqual({
      ...safety(4, ['bulk-review-required']),
      outcomes: OUTCOMES,
      pendingOutcomeCount: 0,
    });
    unsubscribe();
  });

  test('a throwing review command reports busy rather than an outcome', async () => {
    installBridge(folderState({ safety: safety(2, ['bulk-review-required']) }));
    const cloud = (window as unknown as { okDesktop: { cloud: Record<string, unknown> } }).okDesktop
      .cloud;
    cloud.folderReviewApprove = vi.fn(async () => {
      throw new Error('host went away');
    });
    expect(
      await approveCloudFolderReview(BRAIN_URL, {
        bindingId: 'binding-1',
        generation: 2,
        reviewId: 'review-1',
        revision: 'a'.repeat(64),
      }),
    ).toMatchObject({ ok: false, reason: 'busy', message: 'host went away', status: null });
  });
});

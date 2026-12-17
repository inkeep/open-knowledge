import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { SyncStatusDot } from '@/components/SyncStatusDot';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import type { UncommittedDocDiagnostic } from '@/editor/provider-pool';
import { showRecoveryFailure } from '@/editor/recovered-edits-notice';
import { offerRecoveryCopy, retireRecoveryCopy } from '@/editor/recovery-copy-offers';
import { clearRecoveryFailure } from '@/editor/recovery-failure';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { resolveStorageNamespace } from '@/lib/brain-capabilities';
import { getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import {
  navigateAfterBrainSave,
  registerBrainSessionRecovery,
  reportBrainAccountChanged,
  saveBrainWorkBeforeSwitch,
} from '@/lib/brain-session-ended';
import { bindCloudConnectionSocket } from '@/lib/cloud-connection';
import { type FakeCloudSocket, fakeCloudSocket } from '@/lib/cloud-connection.test-helper';
import { reportCloudConvertStatus } from '@/lib/cloud-convert-running';
import type { HeldNewPage } from '@/lib/held-new-pages';
import { notePageCreateRefused, notePageCreateSettled } from '@/lib/page-create-refusals';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import {
  SAVE_STUCK_AFTER_MS,
  SAVING_SLOW_AFTER_MS,
  SYNC_SUCCESS_SHOWN_MS,
} from '@/lib/sync-status';
import { toast as okToast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const brain = vi.hoisted(() => ({ cloud: false }));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => brain.cloud,
}));

type DraftChangeHandler =
  | ((change: {
      readonly fromDocumentPath: string;
      readonly toDocumentPath: string | null;
    }) => void)
  | null;

function fakePool() {
  let pending: string[] = [];
  let onDraftChange: DraftChangeHandler = null;
  let awaitingCreate: HeldNewPage[] = [];
  let createdFromHold: HeldNewPage[] = [];
  const unsynced = new Set<() => void>();
  const committed = new Set<(documentPath: string) => void>();
  return {
    documentPathsUncommitted: () => [...pending],
    documentPathsOnlyUnreadable: () => [],
    uncommittedDiagnostics: (documentPaths: readonly string[]): UncommittedDocDiagnostic[] =>
      documentPaths.map((documentPath) => ({
        documentPath,
        pending: { storedLease: 'released', editedHere: null },
        open: false,
        attached: false,
        unsyncedChanges: 0,
        uncommittedEdits: false,
        buffered: false,
      })),
    heldNewPages: () => ({ awaiting: [...awaitingCreate], created: [...createdFromHold] }),
    addUnsyncedWorkListener(listener: () => void) {
      unsynced.add(listener);
      return () => unsynced.delete(listener);
    },
    addCommitListener(listener: (documentPath: string) => void) {
      committed.add(listener);
      return () => committed.delete(listener);
    },
    setOnDraftChange(handler: DraftChangeHandler) {
      onDraftChange = handler;
    },
    changeDraft(fromDocumentPath: string, toDocumentPath: string | null) {
      if (onDraftChange === null) throw new Error('no draft change handler is registered');
      onDraftChange({ fromDocumentPath, toDocumentPath });
    },
    resyncUnsavedWork() {},
    setPending(next: string[]) {
      pending = next;
      for (const listener of unsynced) listener();
    },
    setAwaitingCreate(next: string[]) {
      awaitingCreate = next.map((documentPath) => ({
        documentPath,
        holdId: `hold-of-${documentPath}`,
      }));
      for (const listener of unsynced) listener();
    },
    created(documentPath: string) {
      createdFromHold = [
        ...createdFromHold,
        ...awaitingCreate.filter((page) => page.documentPath === documentPath),
      ];
      awaitingCreate = awaitingCreate.filter((page) => page.documentPath !== documentPath);
      for (const listener of unsynced) listener();
    },
    commit(documentPath: string) {
      for (const listener of committed) listener(documentPath);
    },
  };
}

const context = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => context.value,
}));

let pool: ReturnType<typeof fakePool>;
let socket: FakeCloudSocket;
let releaseCloudSocket: () => void = () => {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  pool = fakePool();
  socket = fakeCloudSocket('connected');
});

afterEach(async () => {
  cleanup();
  switchBrainScope({ brainPath: null });
  okToast.clearAll();
  releaseCloudSocket();
  releaseCloudSocket = () => {};
  resetAppUpdateRequiredForTests();
  vi.useRealTimers();
  await new Promise((resolve) => requestAnimationFrame(resolve));
});

function useCloudBrain() {
  brain.cloud = true;
  context.value = { providerPool: pool, collaborationSession: null, readOnlyDocument: undefined };
  releaseCloudSocket = bindCloudConnectionSocket(socket, socket.closedOnPurpose);
}

function useLocalBrain() {
  brain.cloud = false;
  context.value = {
    providerPool: pool,
    collaborationSession: {
      websocket: socket,
      get closedOnPurpose() {
        return socket.closedOnPurpose();
      },
    },
    readOnlyDocument: undefined,
  };
}

async function advance(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

function shown(): string | null {
  return screen.queryByTestId('sync-status-dot')?.getAttribute('aria-label') ?? null;
}

test('a cloud brain shows it is working offline, lists edits made then, stays gray until they are confirmed, then says it is back online', async () => {
  useCloudBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  expect(shown()).toBeNull();

  act(() => socket.set('disconnected'));
  await advance(19_999);
  expect(shown()).toBeNull();
  await advance(1);
  expect(shown()).toBe('Working offline');

  act(() => pool.setPending(['roadmap']));
  await advance(300);
  expect(shown()).toBe('Working offline · 1 page waiting');

  act(() => socket.set('connected'));
  await advance(0);
  expect(shown()).toBe('Saving…');

  act(() => pool.setPending([]));
  await advance(300);
  expect(shown()).toBe('Back online · 1 page saved');

  await advance(SYNC_SUCCESS_SHOWN_MS);
  expect(shown()).toBeNull();
});

test('a cloud brain whose only offline work is a new page counts it as waiting and says it is back online once the page is created', async () => {
  useCloudBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  act(() => socket.set('disconnected'));
  await advance(20_000);
  act(() => pool.setAwaitingCreate(['untitled']));
  await advance(300);
  expect(shown()).toBe('Working offline · 1 page waiting');

  act(() => socket.set('connected'));
  await advance(SAVING_SLOW_AFTER_MS);
  expect(shown()).toBe('Creating untitled');

  act(() => pool.created('untitled'));
  await advance(300);
  expect(shown()).toBe('Back online · 1 page saved');
});

test('offline, a new page the server refused still counts as waiting and nothing says it is saved on this device', async () => {
  useCloudBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  act(() => socket.set('disconnected'));
  await advance(20_000);
  act(() => {
    notePageCreateRefused('untitled', async () => false, 'No new pages here.', 'window');
    pool.setAwaitingCreate(['untitled']);
  });
  onTestFinished(() => notePageCreateSettled('untitled'));
  await advance(300);

  await userEvent.click(screen.getByTestId('sync-status-dot'));
  await advance(0);
  const popover = screen.getByTestId('sync-status-popover');
  expect(within(popover).getByText('Working offline · 1 page waiting')).toBeTruthy();
  expect(
    within(popover).getByText(
      "These new pages aren't created yet. Their text is kept on this device as you type:",
    ),
  ).toBeTruthy();
  expect(within(popover).queryByText(/saved on this device/)).toBeNull();
});

test('back online still turns green when the brain view remounts as the connection returns', async () => {
  useCloudBrain();
  const first = renderWithI18n(<SyncStatusDot />);
  act(() => socket.set('disconnected'));
  await advance(20_000);
  act(() => pool.setPending(['roadmap']));
  await advance(300);
  expect(shown()).toBe('Working offline · 1 page waiting');

  first.unmount();
  const reopened = fakePool();
  reopened.setPending(['roadmap']);
  pool = reopened;
  context.value = { ...context.value, providerPool: reopened };
  act(() => socket.set('connected'));
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  expect(shown()).toBe('Saving…');

  act(() => reopened.setPending([]));
  await advance(300);
  expect(shown()).toBe('Back online · 1 page saved');
});

test('a dot that remounts after a deadline passed shows the overdue state at once', async () => {
  useLocalBrain();
  const first = renderWithI18n(<SyncStatusDot />);
  act(() => pool.setPending(['onboarding']));
  await advance(300);
  first.unmount();
  await advance(SAVE_STUCK_AFTER_MS);

  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  expect(shown()).toBe('Edits not saved yet');
});

test('a confirmation that lands while the dot is unmounted still counts when it remounts', async () => {
  useLocalBrain();
  const first = renderWithI18n(<SyncStatusDot />);
  act(() => pool.setPending(['onboarding']));
  await advance(300);
  first.unmount();
  await advance(2_000);
  act(() => pool.commit('onboarding'));
  await advance(2_000);

  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  expect(shown()).toBeNull();
  await advance(SAVING_SLOW_AFTER_MS);
  expect(shown()).toBe('Saving…');
});

test('a cloud drop shorter than the grace with nothing waiting never shows a dot', async () => {
  useCloudBrain();
  renderWithI18n(<SyncStatusDot />);
  act(() => socket.set('disconnected'));
  await advance(2_000);
  act(() => socket.set('connected'));
  await advance(30_000);
  expect(shown()).toBeNull();
});

test('a confirmation keeps a page being typed in hidden, and an edit unconfirmed for 3 s then 60 s turns gray then red', async () => {
  useLocalBrain();
  renderWithI18n(<SyncStatusDot />);
  act(() => pool.setPending(['onboarding']));
  await advance(2_000);
  act(() => pool.commit('onboarding'));
  await advance(2_000);
  expect(shown()).toBeNull();

  await advance(SAVING_SLOW_AFTER_MS);
  expect(shown()).toBe('Saving…');

  await advance(SAVE_STUCK_AFTER_MS);
  expect(shown()).toBe('Edits not saved yet');
  expect(screen.getByTestId('sync-status-dot').dataset.tone).toBe('red');
});

test('a new draft that takes back the name of a red page renamed and discarded before the next read turns gray, then red, then green once it saves', async () => {
  useLocalBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  act(() => pool.setPending(['roadmap']));
  await advance(300);
  await advance(SAVE_STUCK_AFTER_MS);
  expect(shown()).toBe('Edits not saved yet');

  act(() => {
    pool.changeDraft('roadmap', 'plan');
    pool.changeDraft('plan', null);
    pool.setPending(['roadmap']);
  });
  await advance(300);
  await advance(SAVING_SLOW_AFTER_MS);
  expect(shown()).toBe('Saving…');

  await advance(SAVE_STUCK_AFTER_MS - SAVING_SLOW_AFTER_MS);
  expect(shown()).toBe('Edits not saved yet');

  act(() => pool.setPending([]));
  await advance(300);
  expect(shown()).toBe('All edits saved');
});

function loggedEvents(spy: { mock: { calls: unknown[][] } }, event: string): unknown[] {
  return spy.mock.calls.flatMap(([line]) => {
    if (typeof line !== 'string' || !line.startsWith('{')) return [];
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === 'object' &&
      parsed !== null &&
      'event' in parsed &&
      parsed.event === event
      ? [parsed]
      : [];
  });
}

test('edits unconfirmed for 60 s name their pages and when the wait began, and the log records which pages waited, why, and when it ended', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  onTestFinished(() => {
    warn.mockRestore();
    info.mockRestore();
  });
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => pool.setPending(['launch-burndown', 'roadmap']));
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  await advance(SAVING_SLOW_AFTER_MS);
  await advance(SAVE_STUCK_AFTER_MS - SAVING_SLOW_AFTER_MS);

  expect(shown()).toBe('Edits not saved yet');
  await advance(100);
  const description = document.querySelector('[data-slot="notice-description"]');
  expect(description?.querySelectorAll('li')).toHaveLength(2);
  expect(description?.textContent).toContain('launch-burndown');
  expect(description?.textContent).toContain('roadmap');
  expect(loggedEvents(warn, 'ok-sync-save-stuck')).toEqual([
    {
      event: 'ok-sync-save-stuck',
      projectKind: 'local',
      connection: 'synced',
      waitedInWindowMs: SAVE_STUCK_AFTER_MS,
      pageCount: 2,
      pages: pool.uncommittedDiagnostics(['launch-burndown', 'roadmap']),
    },
  ]);

  await advance(SAVE_STUCK_AFTER_MS);
  expect(loggedEvents(warn, 'ok-sync-save-stuck')).toHaveLength(1);
  expect(loggedEvents(info, 'ok-sync-save-stuck-ended')).toEqual([]);

  act(() => pool.setPending([]));
  await act(async () => {
    vi.advanceTimersByTime(300);
  });
  expect(shown()).toBe('All edits saved');
  expect(loggedEvents(info, 'ok-sync-save-stuck-ended')).toEqual([
    { event: 'ok-sync-save-stuck-ended', stuckMs: SAVE_STUCK_AFTER_MS + 400, shown: 'fixed' },
  ]);
});

test('a local brain server that drops shows reconnecting after 3 s, stopped after 20 s, and all saved when it is back', async () => {
  useLocalBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);

  act(() => socket.set('disconnected'));
  await advance(2_999);
  expect(shown()).toBeNull();
  await advance(1);
  expect(shown()).toBe('Reconnecting to this brain…');

  await advance(17_000);
  expect(shown()).toBe("This brain's server stopped");

  act(() => socket.set('connected'));
  await advance(0);
  expect(shown()).toBe('All edits saved');
  await advance(SYNC_SUCCESS_SHOWN_MS);
  expect(shown()).toBeNull();
});

test('a refused page offered with a recovered copy turns the dot red until the copy is dealt with', async () => {
  useLocalBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  act(() =>
    offerRecoveryCopy({
      id: 'refused-roadmap',
      documentPath: 'roadmap',
      namespace: resolveStorageNamespace(),
      refused: true,
      onSave: undefined,
      onDownload: () => {},
      onDiscard: async () => true,
      detail: undefined,
    }),
  );
  await advance(0);
  expect(shown()).toBe("Couldn't save roadmap");

  act(() => retireRecoveryCopy('refused-roadmap'));
  await advance(SYNC_SUCCESS_SHOWN_MS);
  expect(shown()).toBeNull();
});

test('unsent edits kept for a reason other than a refusal say they were kept, and a refused page alongside them outranks them', async () => {
  useLocalBrain();
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  const offer = (id: string, documentPath: string, refused: boolean) => {
    const copy = {
      id,
      documentPath,
      namespace: resolveStorageNamespace(),
      onSave: undefined,
      onDownload: () => {},
      onDiscard: async () => true,
    };
    offerRecoveryCopy(
      refused
        ? { ...copy, refused: true, detail: undefined }
        : {
            ...copy,
            refused: false,
            detail: `Unsent edits to "${documentPath}" were saved on this device because the document was changed elsewhere.`,
          },
    );
  };
  onTestFinished(() => {
    retireRecoveryCopy('kept-plan');
    retireRecoveryCopy('kept-launch');
    retireRecoveryCopy('refused-roadmap');
  });

  act(() => offer('kept-plan', 'plan', false));
  await advance(0);
  expect(shown()).toBe('Kept unsent edits to plan');

  act(() => offer('kept-launch', 'launch', false));
  await advance(0);
  expect(shown()).toBe('Kept unsent edits to 2 pages');

  act(() => offer('refused-roadmap', 'roadmap', true));
  await advance(0);
  expect(shown()).toBe("Couldn't save roadmap");
});

test('a read-only document never shows the dot', async () => {
  useLocalBrain();
  context.value = { ...context.value, readOnlyDocument: { documentPath: 'shared' } };
  renderWithI18n(<SyncStatusDot />);
  act(() => socket.set('disconnected'));
  await advance(30_000);
  expect(shown()).toBeNull();
});

test('signed in as someone else on a cloud brain is a toast, not the dot', async () => {
  useCloudBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => reportBrainAccountChanged('collaboration'));
  await advance(0);
  expect(shown()).toBeNull();
  expect(toastTitles()).toEqual(['Signed in as someone else']);
});

test('an account change on a cloud brain whose dot shows it raises no account dialog, which stands in once the dot stops tracking', async () => {
  useCloudBrain();
  const page = () => (
    <>
      <BaseToaster />
      <SyncStatusDot />
      <BrainAccountRecoveryDialog />
    </>
  );
  const view = renderWithI18n(page());
  await advance(0);

  act(() => reportBrainAccountChanged('collaboration'));
  await advance(0);

  expect(screen.queryByRole('dialog', { name: 'Your account changed' })).toBeNull();
  expect(toastTitles()).toEqual(['Signed in as someone else']);

  context.value = { ...context.value, readOnlyDocument: { documentPath: 'shared' } };
  view.rerender(page());
  await advance(0);

  expect(screen.getByRole('dialog', { name: 'Your account changed' })).toBeTruthy();
});

function toastTitles() {
  return shownNotices().map(({ title }) => title);
}

const STALE_CHUNK = "Couldn't load part of the app";

function failToLoadPartOfTheApp() {
  showStaleChunkToast({
    id: 'code-editor-stale-chunk',
    title: STALE_CHUNK,
    description: 'A newer version may have been deployed since this tab opened.',
    reloadLabel: 'Reload',
  });
}

test('a part of the app that fails to load while the window’s dot asks for an update shows only the update notice', async () => {
  useCloudBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => failToLoadPartOfTheApp());
  await advance(0);
  expect(shownNotices().map(({ title }) => title)).toEqual([STALE_CHUNK]);
  act(() => okToast.clear(toastId('code-editor-stale-chunk')));
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' }));
  await advance(0);
  expect(shown()).toBe('Reload to keep saving');

  act(() => failToLoadPartOfTheApp());
  await advance(0);

  expect(toastTitles()).toEqual(['Reload to keep saving']);
});

test('a part of the app that fails to load under another red state still says so with Reload, on every attempt', async () => {
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  onTestFinished(() => retireRecoveryCopy('refused-roadmap'));
  act(() =>
    offerRecoveryCopy({
      id: 'refused-roadmap',
      documentPath: 'roadmap',
      namespace: resolveStorageNamespace(),
      refused: true,
      onSave: undefined,
      onDownload: () => {},
      onDiscard: async () => true,
      detail: undefined,
    }),
  );
  await advance(0);
  const refused = "Couldn't save roadmap";
  expect(shown()).toBe(refused);

  act(() => failToLoadPartOfTheApp());
  await advance(0);
  expect(toastTitles()).toEqual([STALE_CHUNK, refused]);

  act(() => okToast.clear(toastId('code-editor-stale-chunk')));
  await vi.waitFor(() => expect(toastTitles()).toEqual([refused]));
  act(() => failToLoadPartOfTheApp());
  await advance(0);
  expect(toastTitles()).toEqual([STALE_CHUNK, refused]);
});

test('a part of the app that fails to load in a read-only file window still says so, though its dot tracks nothing', async () => {
  useCloudBrain();
  context.value = { ...context.value, readOnlyDocument: { documentPath: 'shared' } };
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' }));
  await advance(0);
  expect(shown()).toBeNull();

  act(() => failToLoadPartOfTheApp());
  await advance(0);
  expect(toastTitles()).toEqual([STALE_CHUNK]);
  const navigations = catchPageNavigations();
  await userEvent.click(
    within(screen.getByRole('dialog', { name: STALE_CHUNK })).getByRole('button', {
      name: 'Reload',
    }),
  );
  expect(navigations.map((event) => event.navigationType)).toEqual(['reload']);
});

test('unsent edits that could not be kept turn the window’s dot red with a toast that can be closed, in place of their own', async () => {
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);

  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);

  expect(shown()).toBe("Couldn't save a recovery copy");
  expect(toastTitles()).toEqual(["Couldn't save a recovery copy"]);
  const [card] = shownNoticeCards();
  expect(within(card).getByRole('button', { name: 'Close toast' })).toBeVisible();
});

test('unsent edits that could not be kept in a window without the dot show their own toast until a copy is kept', async () => {
  useLocalBrain();
  renderWithI18n(<BaseToaster />);
  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);

  expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save a recovery copy"]);
  expect(
    within(screen.getByRole('dialog', { name: "Couldn't save a recovery copy" })).getByRole(
      'button',
      { name: 'Close toast' },
    ),
  ).toBeVisible();

  act(() => clearRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);
  await vi.waitFor(() => expect(shownNotices()).toEqual([]));
});

test('unsent edits a closed page could not keep, in a window without the dot, offer Try again in their own toast, which shows it is trying and then that it still could not keep them', async () => {
  useLocalBrain();
  renderWithI18n(<BaseToaster />);
  const { promise: attempt, resolve: settle } = Promise.withResolvers<void>();
  const keepAgain = vi.fn(() => attempt);
  act(() => showRecoveryFailure(new Y.Doc(), getBrainScopeSignal(), keepAgain));
  await advance(0);
  expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save a recovery copy"]);

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(1_000);

  expect(keepAgain).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Trying again' })).toBeTruthy();
  await act(async () => settle());
  await advance(0);
  expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save a recovery copy"]);
  expect(screen.getByText("Still couldn't keep a copy.")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

test('unsent edits that could not be kept get their own toast when the dot showing them goes away', async () => {
  useLocalBrain();
  const page = (withDot: boolean) => (
    <>
      <BaseToaster />
      {withDot ? <SyncStatusDot /> : null}
    </>
  );
  const view = renderWithI18n(page(true));
  await advance(0);
  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);
  expect(shown()).toBe("Couldn't save a recovery copy");
  await userEvent.click(screen.getByRole('button', { name: 'Close toast' }));
  await advance(1_000);
  await vi.waitFor(() => expect(toastTitles()).toEqual([]));

  view.rerender(page(false));
  await advance(0);

  await vi.waitFor(() =>
    expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save a recovery copy"]),
  );
  expect(shown()).toBeNull();
});

test('unsent edits that could not be kept while a read-only document is open, whose dot tracks nothing, show their own toast', async () => {
  useLocalBrain();
  context.value = { ...context.value, readOnlyDocument: { documentPath: 'shared' } };
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);

  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);

  expect(shown()).toBeNull();
  expect(shownNotices().map(({ title }) => title)).toEqual(["Couldn't save a recovery copy"]);
});

test('unsent edits that could not be kept stop showing once a later copy is kept', async () => {
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);
  expect(shown()).toBe("Couldn't save a recovery copy");

  act(() => clearRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);

  expect(shown()).toBeNull();
  await vi.waitFor(() => expect(toastTitles()).toEqual([]));
});

test("an edit refused while unsent edits could not be kept lists both in the dot's popover, the refusal first, and the dot toasts both", async () => {
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  act(() =>
    offerRecoveryCopy({
      id: 'refused-beside-failure',
      documentPath: 'roadmap',
      namespace: resolveStorageNamespace(),
      refused: true,
      onSave: undefined,
      onDownload: () => {},
      onDiscard: async () => true,
      detail: undefined,
    }),
  );
  onTestFinished(() => retireRecoveryCopy('refused-beside-failure'));
  await advance(0);

  await userEvent.click(screen.getByTestId('sync-status-dot'));
  await advance(0);
  const popover = screen.getByTestId('sync-status-popover');
  expect(
    within(popover)
      .getAllByTestId('sync-status-issue')
      .map((card) => within(card).getByRole('heading').textContent),
  ).toEqual(["Couldn't save roadmap", "Couldn't save a recovery copy"]);
  expect(toastTitles().toSorted()).toEqual(
    ["Couldn't save roadmap", "Couldn't save a recovery copy"].toSorted(),
  );
});

test('an edit refused while unsent edits could not be kept still shows on the dot, which shows the failure again once the refusal goes', async () => {
  useLocalBrain();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => showRecoveryFailure('roadmap', getBrainScopeSignal()));
  await advance(0);
  act(() =>
    offerRecoveryCopy({
      id: 'refused-after-failure',
      documentPath: 'roadmap',
      namespace: resolveStorageNamespace(),
      refused: true,
      onSave: undefined,
      onDownload: () => {},
      onDiscard: async () => true,
      detail: undefined,
    }),
  );
  onTestFinished(() => retireRecoveryCopy('refused-after-failure'));
  await advance(0);

  expect(shown()).toBe("Couldn't save roadmap");
  await vi.waitFor(() =>
    expect(toastTitles().toSorted()).toEqual(
      ["Couldn't save roadmap", "Couldn't save a recovery copy"].toSorted(),
    ),
  );

  act(() => retireRecoveryCopy('refused-after-failure'));
  await advance(0);

  expect(shown()).toBe("Couldn't save a recovery copy");
  await vi.waitFor(() => expect(toastTitles()).toEqual(["Couldn't save a recovery copy"]));
});

const DEVICE_SAVE_FAILED =
  'Your edits could not be saved on this device. Keep this tab open and try again.';

async function nextFrames() {
  await act(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await advance(0);
}

function deviceThatRefusesSaves() {
  const device = {
    failing: true,
    saving: null as PromiseWithResolvers<void> | null,
  };
  onTestFinished(
    registerBrainSessionRecovery({
      save: async () => {
        await device.saving?.promise;
        if (device.failing) throw new Error('the device refused the write');
      },
      resume: () => {},
    }),
  );
  return device;
}

test('a save before leaving that fails with no retry of its own offers Try again in one lasting toast, which shows the save running and then that the edits are saved and leaving needs repeating, until leaving saves again', async () => {
  useLocalBrain();
  const device = deviceThatRefusesSaves();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);

  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(10_000);
  expect(shown()).toBe("Couldn't save your edits on this device");
  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);
  expect(screen.getByTestId('sync-status-announcer').textContent).toBe('');

  device.failing = false;
  device.saving = Promise.withResolvers<void>();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(5_000);

  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);
  expect(
    within(screen.getByRole('dialog', { name: DEVICE_SAVE_FAILED })).getByRole('button', {
      name: 'Saving',
    }),
  ).toHaveAttribute('aria-busy', 'true');
  expect(shown()).toBe("Couldn't save your edits on this device");
  await userEvent.click(screen.getByTestId('sync-status-dot'));
  await advance(0);
  const popover = screen.getByTestId('sync-status-popover');
  expect(within(popover).getByRole('button', { name: 'Saving' })).toBeTruthy();

  device.saving.resolve();
  await advance(0);

  expect(shown()).toBeNull();
  expect(toastTitles()).toEqual(['Your edits are saved. Try leaving again to continue.']);
  await advance(30_000);
  expect(toastTitles()).toEqual(['Your edits are saved. Try leaving again to continue.']);

  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(true);
  });
  await nextFrames();
  expect(toastTitles()).toEqual([]);
});

test('a save before leaving whose Try again fails again brings back the failure and its Try again, with the popover no longer saving', async () => {
  useLocalBrain();
  deviceThatRefusesSaves();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(0);

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(0);

  expect(shown()).toBe("Couldn't save your edits on this device");
  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);
  await userEvent.click(screen.getByTestId('sync-status-dot'));
  await advance(0);
  const popover = screen.getByTestId('sync-status-popover');
  expect(within(popover).getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(within(popover).queryByRole('button', { name: 'Saving' })).toBeNull();
});

test('a failed save before leaving closes its notice when another brain opens', async () => {
  useLocalBrain();
  deviceThatRefusesSaves();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(0);
  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);

  act(() => switchBrainScope({ brainPath: '/acme/another-brain' }));
  await nextFrames();

  expect(toastTitles()).toEqual([]);
  expect(shown()).toBeNull();
});

test('a retried save that fails after another brain opens reports nothing in that brain', async () => {
  useLocalBrain();
  const device = deviceThatRefusesSaves();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(0);
  device.saving = Promise.withResolvers<void>();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(0);
  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);
  expect(screen.getByRole('button', { name: 'Saving' })).toHaveAttribute('aria-busy', 'true');

  act(() => switchBrainScope({ brainPath: '/acme/another-brain' }));
  await nextFrames();
  expect(toastTitles()).toEqual([]);
  device.saving.resolve();
  await nextFrames();

  expect(toastTitles()).toEqual([]);
  expect(shown()).toBeNull();
});

test('a save before signing out that fails offers Try again, which saves the edits again without signing out and says to sign out again', async () => {
  useLocalBrain();
  const device = deviceThatRefusesSaves();
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  const navigate = vi.fn(() => undefined);

  await act(async () => {
    expect(await navigateAfterBrainSave(navigate, 'sign-out')).toBe(false);
  });
  await advance(0);
  expect(shown()).toBe("Couldn't save your edits on this device");
  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);

  device.failing = false;
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await advance(0);

  expect(shown()).toBeNull();
  expect(toastTitles()).toEqual(['Your edits are saved. Sign out again to continue.']);
  expect(navigate).not.toHaveBeenCalled();
});

test('a save on this device that fails shows its own toast while the dot shows an update is required', async () => {
  useLocalBrain();
  onTestFinished(
    registerBrainSessionRecovery({
      save: async () => {
        throw new Error('the device refused the write');
      },
      resume: () => {},
    }),
  );
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: '0.1.0' }));
  await advance(0);

  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(0);

  expect(shown()).toBe('Reload to keep saving');
  expect(toastTitles().toSorted()).toEqual(
    ['Reload to keep saving', DEVICE_SAVE_FAILED].toSorted(),
  );
});

test('a save on this device that failed in a window without the dot shows its own toast', async () => {
  useLocalBrain();
  onTestFinished(
    registerBrainSessionRecovery({
      save: async () => {
        throw new Error('the device refused the write');
      },
      resume: () => {},
    }),
  );
  renderWithI18n(<BaseToaster />);

  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch()).toBe(false);
  });
  await advance(0);

  expect(toastTitles()).toEqual([DEVICE_SAVE_FAILED]);
});

test('edits that could not be saved on this device keep their own toast and turn the dot red until a retry saves them', async () => {
  useLocalBrain();
  let failing = true;
  onTestFinished(
    registerBrainSessionRecovery({
      save: async () => {
        if (failing) throw new Error('the device refused the write');
      },
      resume: () => {},
    }),
  );
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);
  const retry = vi.fn();

  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch({ retry })).toBe(false);
  });
  await advance(0);
  expect(shown()).toBe("Couldn't save your edits on this device");
  expect(toastTitles()).toEqual([
    'Your edits could not be saved on this device. Keep this tab open and try again.',
  ]);

  failing = false;
  await act(async () => {
    expect(await saveBrainWorkBeforeSwitch({ retry })).toBe(true);
  });
  await advance(0);
  expect(shown()).toBeNull();
  await vi.waitFor(() => expect(toastTitles()).toEqual([]));
});

test('a brain moving to the cloud shows the dot’s gray moving state while its server is away, with no toast and no stopped server', async () => {
  useLocalBrain();
  onTestFinished(() => reportCloudConvertStatus(null));
  renderWithI18n(
    <>
      <BaseToaster />
      <SyncStatusDot />
    </>,
  );
  await advance(0);

  act(() =>
    reportCloudConvertStatus({
      attemptId: 'attempt-1',
      stage: 'uploading',
      progress: null,
      problem: null,
      planLimit: null,
      message: null,
      projectUrl: null,
      canStop: true,
      waiting: [],
    }),
  );
  act(() => socket.set('disconnected'));
  await advance(30_000);

  expect(shown()).toBe('Moving this brain to the cloud');
  expect(screen.getByTestId('sync-status-dot').dataset.tone).toBe('gray');
  expect(toastTitles()).toEqual([]);

  act(() => socket.set('connected'));
  await advance(0);
  expect(shown()).toBeNull();
});

test('a move to the cloud that ends while the brain’s server is still away shows the stopped server', async () => {
  useLocalBrain();
  onTestFinished(() => reportCloudConvertStatus(null));
  renderWithI18n(<SyncStatusDot />);
  await advance(0);
  const move = {
    attemptId: 'attempt-1',
    stage: 'uploading',
    progress: null,
    problem: null,
    planLimit: null,
    message: null,
    projectUrl: null,
    canStop: true,
    waiting: [],
  } as const;
  act(() => reportCloudConvertStatus(move));
  act(() => socket.set('disconnected'));
  await advance(30_000);
  expect(shown()).toBe('Moving this brain to the cloud');

  act(() =>
    reportCloudConvertStatus({ ...move, stage: 'failed', problem: 'network', canStop: false }),
  );
  await advance(0);

  expect(shown()).toBe("This brain's server stopped");
});

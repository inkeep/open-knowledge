import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { i18n } from '@/lib/i18n';
import type { Notice, ToastId } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';

const toastLoading = vi.fn<(notice: Notice) => void>();
const toastError = vi.fn<(notice: Notice) => void>();
const toastDismiss = vi.fn<(id: ToastId) => void>();

vi.doMock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error') toastError(notice);
        if (notice.lifetime?.kind === 'loading') toastLoading(notice);
        return actual.toast.show({ ...notice, id: actual.toastId('loading-id') });
      },
      clear(id) {
        toastDismiss(id);
        actual.toast.clear(id);
      },
    },
  };
});

type PromptModule = typeof import('@/lib/install-stale-tab-reload-prompt');
type SavedWorkResult = import('@/lib/install-stale-tab-reload-prompt').SavedWorkResult;
type StoreModule = typeof import('@/lib/server-version-store');
let installStaleTabReloadPrompt: PromptModule['installStaleTabReloadPrompt'];
let staleTabReloadBody: PromptModule['staleTabReloadBody'];
let waitForSavedWork: PromptModule['waitForSavedWork'];
let staleTabReloadPrompt: PromptModule['staleTabReloadPrompt'];
let DeviceSaveError: PromptModule['DeviceSaveError'];
let watchForSavedWork: PromptModule['watchForSavedWork'];
let observeServerVersion: StoreModule['observeServerVersion'];
let resetStore: StoreModule['__resetServerVersionStoreForTests'];
beforeAll(async () => {
  ({
    installStaleTabReloadPrompt,
    staleTabReloadBody,
    waitForSavedWork,
    staleTabReloadPrompt,
    watchForSavedWork,
    DeviceSaveError,
  } = await import('@/lib/install-stale-tab-reload-prompt'));
  ({ observeServerVersion, __resetServerVersionStoreForTests: resetStore } = await import(
    '@/lib/server-version-store'
  ));
});

type PromptState = NonNullable<ReturnType<PromptModule['staleTabReloadPrompt']['getSnapshot']>>;

interface RenderedPrompt {
  readonly body: string;
  readonly detail: string | undefined;
  readonly actionLabel: string;
  readonly onAction: () => void;
  readonly onDismiss: () => void;
}

function renderLastPrompt(): { props: RenderedPrompt } {
  const prompt = staleTabReloadPrompt.getSnapshot();
  if (prompt === null) throw new Error('no reload prompt is showing');
  return {
    props: {
      body: i18n._(prompt.body),
      detail:
        prompt.detail === undefined
          ? undefined
          : 'id' in prompt.detail
            ? i18n._(prompt.detail)
            : renderedMessageText(prompt.detail),
      actionLabel: i18n._(prompt.action.label),
      onAction: prompt.onAction,
      onDismiss: prompt.onDismiss,
    },
  };
}

let shownPrompts: PromptState[] = [];
let stopRecordingPrompts = () => {};

const loadedFrom = { runtimeVersion: '0.83.1', protocolVersion: 2 };
const upgraded = { runtimeVersion: '0.83.2', protocolVersion: 2 };
const flush = () => new Promise((r) => setTimeout(r, 0));

let cleanups: Array<() => void> = [];
type InstallOptions = Parameters<typeof installStaleTabReloadPrompt>[0];
function install(
  opts: Omit<InstallOptions, 'documentPathsToOpen' | 'watchForSavedWork' | 'unsavedWorkReport'> &
    Partial<
      Pick<InstallOptions, 'documentPathsToOpen' | 'watchForSavedWork' | 'unsavedWorkReport'>
    >,
) {
  const cleanup = installStaleTabReloadPrompt({
    documentPathsToOpen: () => [],
    watchForSavedWork: () => () => {},
    unsavedWorkReport: () => ({ sources: [], documentPaths: [] }),
    ...opts,
  });
  if (cleanup) cleanups.push(cleanup);
  return cleanup;
}

beforeEach(() => {
  toastLoading.mockClear();
  toastError.mockClear();
  toastDismiss.mockClear();
  shownPrompts = [];
  stopRecordingPrompts = staleTabReloadPrompt.subscribe(() => {
    const prompt = staleTabReloadPrompt.getSnapshot();
    if (prompt !== null && prompt.busy !== true) shownPrompts.push(prompt);
  });
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  staleTabReloadPrompt.getSnapshot()?.onDismiss();
  stopRecordingPrompts();
  resetStore();
});

function workSource(opts: {
  unsynced: boolean;
  pendingReplay?: boolean;
  settled?: Promise<void>;
  recycleInFlightAfterSettle?: boolean;
}) {
  let unsynced = opts.unsynced;
  let pendingReplay = opts.pendingReplay ?? false;
  let recycleInFlight = opts.recycleInFlightAfterSettle ?? false;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const cb of listeners) cb();
  };
  const resyncUnsavedWork = vi.fn();
  return {
    resyncUnsavedWork,
    source: {
      resyncUnsavedWork,
      awaitMismatchSettled: () => opts.settled ?? Promise.resolve(),
      isMismatchRecycleInFlight: () => recycleInFlight,
      hasUnsavedWork: () => unsynced || pendingReplay,
      addUnsyncedWorkListener: (cb: () => void) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
    },
    finishSync: () => {
      unsynced = false;
      notify();
    },
    finishReplay: () => {
      pendingReplay = false;
      notify();
    },
    finishRecycle: () => {
      recycleInFlight = false;
      notify();
    },
    listenerCount: () => listeners.size,
  };
}

const PROMPT_DETAIL =
  'Reload this tab to bring it up to date. Your edits are saved before it reloads.';
const UNSAVED_REFUSAL =
  "Some edits haven't reached the server yet, so the tab didn't reload. Your edits are still here. Check your connection, then try again.";
const RECONNECTING_REFUSAL =
  "This tab is still reconnecting to OpenKnowledge, so it didn't reload. Try again in a moment.";
const UNCONFIRMED_REFUSAL =
  "This tab couldn't confirm that your edits are saved, so it didn't reload. Your edits are still here.";
const NOT_KEPT_ON_DEVICE_REFUSAL =
  "This tab couldn't keep your edits on this device, so it didn't reload. Copy any edits you want to keep, then reload the page.";
const UNREADABLE_RECORD_REFUSAL =
  "This tab can't check yet whether some edits are saved, so it didn't reload. It keeps checking, and this message changes once no edits are waiting.";

function refusalWatch() {
  let onSaved: (() => void) | null = null;
  const stop = vi.fn();
  return {
    watchForSavedWork: (cb: () => void) => {
      onSaved = cb;
      return stop;
    },
    stop,
    started: () => onSaved !== null,
    saved: () => onSaved?.(),
  };
}

async function refuse(reason: SavedWorkResult, options: Partial<InstallOptions> = {}) {
  const watch = refusalWatch();
  const reload = vi.fn();
  install({
    bridge: undefined,
    waitForSavedWork: () => Promise.resolve(reason),
    watchForSavedWork: watch.watchForSavedWork,
    reload,
    ...options,
  });
  observeServerVersion(loadedFrom);
  observeServerVersion(upgraded);
  renderLastPrompt().props.onAction();
  await flush();
  return { watch, reload };
}

describe('stale tab reload prompt', () => {
  test('stays silent in the desktop app, which runs its own drift prompt', () => {
    const reload = vi.fn();
    const cleanup = install({
      bridge: {} as OkDesktopBridge,
      waitForSavedWork: () => Promise.resolve('saved'),
      reload,
    });

    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);

    expect(cleanup).toBeUndefined();
    expect(shownPrompts).toHaveLength(0);
    expect(reload).not.toHaveBeenCalled();
  });

  test('a browser tab is prompted to reload when the server changes version', () => {
    install({
      bridge: undefined,
      waitForSavedWork: () => Promise.resolve('saved'),
      reload: vi.fn(),
    });

    observeServerVersion(loadedFrom);
    expect(shownPrompts).toHaveLength(0);

    observeServerVersion(upgraded);

    expect(shownPrompts).toHaveLength(1);
    const node = renderLastPrompt();
    expect(node.props.body).toBe(
      'OpenKnowledge on this computer is now v0.83.2, but this tab is still running v0.83.1.',
    );
    expect(node.props.detail).toBe(PROMPT_DETAIL);
    expect(node.props.actionLabel).toBe('Reload');
  });

  test('a restart on the same version does not prompt', () => {
    install({
      bridge: undefined,
      waitForSavedWork: () => Promise.resolve('saved'),
      reload: vi.fn(),
    });

    observeServerVersion(loadedFrom);
    observeServerVersion({ ...loadedFrom });

    expect(shownPrompts).toHaveLength(0);
  });

  test('Reload waits for unsaved edits to reach the server before reloading', async () => {
    const { promise: saving, resolve: finishSaving } = Promise.withResolvers<SavedWorkResult>();
    const reload = vi.fn();
    install({ bridge: undefined, waitForSavedWork: () => saving, reload });
    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);

    renderLastPrompt().props.onAction();
    await flush();
    renderLastPrompt().props.onAction();
    await flush();

    expect(staleTabReloadPrompt.getSnapshot()).not.toBeNull();
    expect(toastLoading).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();

    finishSaving('saved');
    await flush();

    expect(reload).toHaveBeenCalledTimes(1);
  });

  test('while edits are saving the prompt is busy, and Dismiss or another Reload changes nothing', async () => {
    const { promise: saving, resolve: finishSaving } = Promise.withResolvers<SavedWorkResult>();
    const waitForSavedWork = vi.fn(() => saving);
    const reload = vi.fn();
    install({ bridge: undefined, waitForSavedWork, reload });
    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);

    renderLastPrompt().props.onAction();
    await flush();
    expect(staleTabReloadPrompt.getSnapshot()?.busy).toBe(true);
    renderLastPrompt().props.onDismiss();
    renderLastPrompt().props.onAction();
    await flush();

    expect(staleTabReloadPrompt.getSnapshot()?.busy).toBe(true);
    expect(waitForSavedWork).toHaveBeenCalledTimes(1);

    finishSaving('unsaved');
    await flush();

    expect(staleTabReloadPrompt.getSnapshot()?.busy).toBe(false);
    expect(renderLastPrompt().props.detail).toBe(UNSAVED_REFUSAL);
    expect(reload).not.toHaveBeenCalled();
  });

  test('a withheld reload puts its reason inside the prompt that comes back', async () => {
    const { toast } = await import('@/lib/toast');
    const control = toast.show({ title: 'Save refused', tone: 'error' });
    expect(toastError.mock.lastCall?.[0].title).toBe('Save refused');
    toast.clear(control);
    toastError.mockClear();
    const { reload, watch } = await refuse('unsaved');

    expect(reload).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(shownPrompts).toHaveLength(2);
    const node = renderLastPrompt();
    expect(node.props.body).toBe(
      'OpenKnowledge on this computer is now v0.83.2, but this tab is still running v0.83.1.',
    );
    expect(node.props.detail).toBe(UNSAVED_REFUSAL);
    expect(watch.started()).toBe(true);
  });

  test('a reload withheld while the tab is still reconnecting says so instead of blaming edits', async () => {
    await refuse('reconnecting', { documentPathsToOpen: () => ['notes'] });

    expect(renderLastPrompt().props.detail).toBe(RECONNECTING_REFUSAL);
  });

  test('a failure while checking for saved work withholds the reload and records why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const reload = vi.fn();
      install({
        bridge: undefined,
        documentPathsToOpen: () => ['notes'],
        waitForSavedWork: () => Promise.reject(new TypeError('recovery threw')),
        reload,
      });
      observeServerVersion(loadedFrom);
      observeServerVersion(upgraded);

      renderLastPrompt().props.onAction();
      await flush();

      expect(reload).not.toHaveBeenCalled();
      expect(toastDismiss).toHaveBeenCalledWith('toast:loading-id');
      expect(renderLastPrompt().props.detail).toBe(UNCONFIRMED_REFUSAL);
      const logged = warn.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(logged).toContainEqual({
        event: 'ok-stale-tab-reload-withheld',
        reason: 'unconfirmed',
        docsToOpenCount: 1,
        sources: [],
        documentPaths: [],
        errorName: 'TypeError',
        errorMessage: 'recovery threw',
      });
    } finally {
      warn.mockRestore();
    }
  });

  test('edits that cannot be kept on this device withhold the reload and say what to do', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const watch = refusalWatch();
      const reload = vi.fn();
      install({
        bridge: undefined,
        documentPathsToOpen: () => ['notes'],
        waitForSavedWork: () =>
          Promise.reject(new DeviceSaveError('Error: Pending edits do not have local persistence')),
        watchForSavedWork: watch.watchForSavedWork,
        reload,
      });
      observeServerVersion(loadedFrom);
      observeServerVersion(upgraded);

      renderLastPrompt().props.onAction();
      await flush();

      expect(reload).not.toHaveBeenCalled();
      expect(renderLastPrompt().props.detail).toBe(NOT_KEPT_ON_DEVICE_REFUSAL);
      expect(renderLastPrompt().props.actionLabel).toBe('Try again');
      expect(watch.started()).toBe(false);
      const logged = warn.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(logged).toContainEqual({
        event: 'ok-stale-tab-reload-withheld',
        reason: 'not-kept-on-device',
        docsToOpenCount: 1,
        sources: [],
        documentPaths: [],
        errorName: 'DeviceSaveError',
        errorMessage: 'Error: Pending edits do not have local persistence',
      });
    } finally {
      warn.mockRestore();
    }
  });

  test('a failed check keeps its reason even though nothing is left unsaved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const work = workSource({ unsynced: false });
      install({
        bridge: undefined,
        waitForSavedWork: () => Promise.reject(new Error('recycle threw')),
        watchForSavedWork: (onSaved) => watchForSavedWork(work.source, onSaved),
        reload: vi.fn(),
      });
      observeServerVersion(loadedFrom);
      observeServerVersion(upgraded);

      renderLastPrompt().props.onAction();
      await flush();
      await flush();

      expect(renderLastPrompt().props.detail).toBe(UNCONFIRMED_REFUSAL);
      expect(renderLastPrompt().props.actionLabel).toBe('Reload');
      expect(work.listenerCount()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  test('a withheld reload names the unopened documents holding unsaved edits', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await refuse('unsaved', {
        documentPathsToOpen: () => ['notes', 'plans/q4'],
        unsavedWorkReport: () => ({
          sources: ['pending-sync', 'unacknowledged'],
          documentPaths: ['notes', 'plans/q4', 'today'],
        }),
      });

      expect(renderLastPrompt().props.detail).toBe(
        "Some edits haven't reached the server yet, so the tab didn't reload. Open notes and plans/q4 to save them, then reload.",
      );
      const logged = warn.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(logged).toContainEqual({
        event: 'ok-stale-tab-reload-withheld',
        reason: 'unsaved',
        docsToOpenCount: 2,
        sources: ['pending-sync', 'unacknowledged'],
        documentPaths: ['notes', 'plans/q4', 'today'],
      });
    } finally {
      warn.mockRestore();
    }
  });

  test('a reload held only by edits whose record this tab cannot read says it keeps checking, and comes back once they are saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { watch } = await refuse('unsaved', {
        unsavedWorkReport: () => ({ sources: ['unreadable-record'], documentPaths: ['notes'] }),
      });

      expect(renderLastPrompt().props.detail).toBe(UNREADABLE_RECORD_REFUSAL);
      expect(renderLastPrompt().props.actionLabel).toBe('Reload');
      expect(watch.started()).toBe(true);
      watch.saved();
      expect(renderLastPrompt().props.detail).toBe(PROMPT_DETAIL);
    } finally {
      warn.mockRestore();
    }
  });

  test('a reload held by this tab’s own edits as well keeps the usual reason', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await refuse('unsaved', {
        unsavedWorkReport: () => ({
          sources: ['unacknowledged', 'unreadable-record'],
          documentPaths: ['notes'],
        }),
      });

      expect(renderLastPrompt().props.detail).toBe(UNSAVED_REFUSAL);
    } finally {
      warn.mockRestore();
    }
  });

  test('caps a long list of documents in the withheld reload prompt', async () => {
    await refuse('unsaved', { documentPathsToOpen: () => ['a', 'b', 'c', 'd', 'e'] });

    expect(renderLastPrompt().props.detail).toBe(
      "Some edits haven't reached the server yet, so the tab didn't reload. Open a, b, and 3 others to save them, then reload.",
    );
  });

  test('the reason goes back to the usual prompt once the edits are saved', async () => {
    const { watch } = await refuse('unsaved');

    watch.saved();

    expect(shownPrompts).toHaveLength(3);
    expect(renderLastPrompt().props.detail).toBe(PROMPT_DETAIL);
  });

  test('Not now on a withheld reload stops watching for saved edits', async () => {
    const { watch } = await refuse('unsaved');

    renderLastPrompt().props.onDismiss();

    expect(watch.stop).toHaveBeenCalledTimes(1);
    expect(staleTabReloadPrompt.getSnapshot()).toBeNull();
  });

  test('the server returning to the loaded version withdraws a withheld reload', async () => {
    const { watch } = await refuse('unsaved');
    toastDismiss.mockClear();

    observeServerVersion(loadedFrom);

    expect(watch.stop).toHaveBeenCalledTimes(1);
    expect(staleTabReloadPrompt.getSnapshot()).toBeNull();
  });

  test('clicking Reload again stops watching the previous refusal', async () => {
    const { watch } = await refuse('unsaved');

    renderLastPrompt().props.onAction();

    expect(watch.stop).toHaveBeenCalledTimes(1);
  });

  test('a withheld reload does not bring the prompt back once the server is back in sync', async () => {
    const { promise: saving, resolve: finishSaving } = Promise.withResolvers<SavedWorkResult>();
    const watch = refusalWatch();
    install({
      bridge: undefined,
      waitForSavedWork: () => saving,
      watchForSavedWork: watch.watchForSavedWork,
      reload: vi.fn(),
    });
    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);
    renderLastPrompt().props.onAction();
    await flush();

    observeServerVersion(loadedFrom);
    finishSaving('unsaved');
    await flush();

    expect(shownPrompts).toHaveLength(1);
    expect(watch.started()).toBe(false);
  });

  test('Not now dismisses without reloading', () => {
    const reload = vi.fn();
    install({ bridge: undefined, waitForSavedWork: () => Promise.resolve('saved'), reload });
    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);

    renderLastPrompt().props.onDismiss();

    expect(staleTabReloadPrompt.getSnapshot()).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  test('the prompt is withdrawn when the server returns to the loaded version', () => {
    install({
      bridge: undefined,
      waitForSavedWork: () => Promise.resolve('saved'),
      reload: vi.fn(),
    });
    observeServerVersion(loadedFrom);
    observeServerVersion(upgraded);
    toastDismiss.mockClear();

    observeServerVersion(loadedFrom);

    expect(staleTabReloadPrompt.getSnapshot()).toBeNull();
  });

  test('teardown stops prompting and stops watching a withheld reload', async () => {
    const { watch } = await refuse('unsaved');
    for (const cleanup of cleanups) cleanup();
    cleanups = [];
    shownPrompts = [];

    observeServerVersion({ runtimeVersion: '0.83.3', protocolVersion: 2 });

    expect(watch.stop).toHaveBeenCalledTimes(1);
    expect(shownPrompts).toHaveLength(0);
  });
});

describe('stale tab reload copy', () => {
  test('names a build change when the server no longer reports its version', () => {
    const body = staleTabReloadBody({
      loaded: loadedFrom,
      current: { runtimeVersion: null, protocolVersion: null },
    });
    expect(body).toBe(
      'OpenKnowledge on this computer changed to a different build, but this tab is still running the old one.',
    );
  });
});

describe('waitForSavedWork', () => {
  test('resolves saved at once when nothing is pending', async () => {
    const { source } = workSource({ unsynced: false });

    await expect(waitForSavedWork(source, 1000)).resolves.toBe('saved');
  });

  test('waits for pending edits to be acknowledged', async () => {
    const work = workSource({ unsynced: true });

    const result = waitForSavedWork(work.source, 1000);
    await flush();
    expect(work.listenerCount()).toBe(1);
    work.finishSync();

    await expect(result).resolves.toBe('saved');
    expect(work.listenerCount()).toBe(0);
  });

  test('asks the source to send its unsaved work again before waiting for it', async () => {
    const work = workSource({ unsynced: true });

    const result = waitForSavedWork(work.source, 1000);
    await flush();
    expect(work.resyncUnsavedWork).toHaveBeenCalledTimes(1);
    work.finishSync();

    await expect(result).resolves.toBe('saved');
  });

  test('sends nothing again when nothing is unsaved', async () => {
    const work = workSource({ unsynced: false });

    await expect(waitForSavedWork(work.source, 1000)).resolves.toBe('saved');
    expect(work.resyncUnsavedWork).not.toHaveBeenCalled();
  });

  test('waits for an edit buffered across the restart to replay', async () => {
    const work = workSource({ unsynced: false, pendingReplay: true });
    let done = false;

    const result = waitForSavedWork(work.source, 1000).then((saved) => {
      done = true;
      return saved;
    });
    await flush();
    expect(done).toBe(false);
    work.finishReplay();

    await expect(result).resolves.toBe('saved');
  });

  test('reports reconnecting when another server-restart recovery has started', async () => {
    const work = workSource({ unsynced: false, recycleInFlightAfterSettle: true });

    await expect(waitForSavedWork(work.source, 1000)).resolves.toBe('reconnecting');
  });

  test('reports reconnecting when recovery outlasts the deadline', async () => {
    vi.useFakeTimers();
    try {
      const work = workSource({ unsynced: false, settled: new Promise<void>(() => {}) });

      const result = waitForSavedWork(work.source, 1000);
      await vi.advanceTimersByTimeAsync(1001);

      await expect(result).resolves.toBe('reconnecting');
    } finally {
      vi.useRealTimers();
    }
  });

  test('waits for a server-restart recovery to finish first', async () => {
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    const work = workSource({ unsynced: false, settled });
    let done = false;

    const result = waitForSavedWork(work.source, 1000).then((saved) => {
      done = true;
      return saved;
    });
    await flush();
    expect(done).toBe(false);
    settle();

    await expect(result).resolves.toBe('saved');
  });

  test('gives up when edits stay pending past the deadline', async () => {
    vi.useFakeTimers();
    try {
      const work = workSource({ unsynced: true });

      const result = waitForSavedWork(work.source, 1000);
      await vi.advanceTimersByTimeAsync(1001);

      await expect(result).resolves.toBe('unsaved');
      expect(work.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('watchForSavedWork', () => {
  test('reports once recovery has settled and nothing is unsaved', async () => {
    const work = workSource({ unsynced: false });
    const onSaved = vi.fn();

    watchForSavedWork(work.source, onSaved);
    await flush();

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(work.listenerCount()).toBe(0);
  });

  test('waits for edits to be acknowledged, then reports once', async () => {
    const work = workSource({ unsynced: true });
    const onSaved = vi.fn();

    watchForSavedWork(work.source, onSaved);
    await flush();
    expect(onSaved).not.toHaveBeenCalled();
    work.finishSync();
    work.finishSync();

    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(work.listenerCount()).toBe(0);
  });

  test('waits while another server-restart recovery is running', async () => {
    const work = workSource({ unsynced: false, recycleInFlightAfterSettle: true });
    const onSaved = vi.fn();

    watchForSavedWork(work.source, onSaved);
    await flush();
    expect(onSaved).not.toHaveBeenCalled();
    work.finishRecycle();

    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  test('stopping it before recovery settles means it never reports', async () => {
    const { promise: settled, resolve: settle } = Promise.withResolvers<void>();
    const work = workSource({ unsynced: false, settled });
    const onSaved = vi.fn();

    const stop = watchForSavedWork(work.source, onSaved);
    stop();
    settle();
    await flush();

    expect(onSaved).not.toHaveBeenCalled();
    expect(work.listenerCount()).toBe(0);
  });
});

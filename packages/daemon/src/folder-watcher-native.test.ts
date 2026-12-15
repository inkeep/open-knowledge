import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { RelevanceToken } from './activity-settler.ts';
import { resolveDocTarget } from './doc-target.ts';
import type { subscribeCoreFolderChanges } from './folder-core-watcher.ts';
import {
  type FolderEvent,
  type FolderWatcherConfig,
  type FolderWatcherHandle,
  type RawEventKind,
  startFolderWatcherWithBackend,
  type WatcherIntake,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { ownedWait } from './owned-wait.test-helper.ts';

function nativeBoundary() {
  type CoreOptions = Parameters<typeof subscribeCoreFolderChanges>[0];
  const subscriptions: Array<{
    send: CoreOptions['onEvent'];
    rescan: CoreOptions['onRescan'];
    fail: CoreOptions['onError'];
    folder: string;
    closes: number;
  }> = [];
  const subscribe: typeof subscribeCoreFolderChanges = async (options) => {
    const subscription = {
      send: options.onEvent,
      rescan: options.onRescan,
      fail: options.onError,
      folder: options.folder,
      closes: 0,
    };
    subscriptions.push(subscription);
    return {
      close: async () => {
        subscription.closes++;
      },
    };
  };
  return {
    subscribe,
    subscriptions,
    latest() {
      const subscription = subscriptions.at(-1);
      if (subscription === undefined) throw new Error('the native subscription was not registered');
      return subscription;
    },
  };
}

describe('native backend through the folder watcher pipeline', () => {
  let folder: string;
  let handles: FolderWatcherHandle[];
  let releases: Array<() => void>;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-native-folder-pipeline-')));
    handles = [];
    releases = [];
  });

  afterEach(async () => {
    for (const release of releases) release();
    await Promise.all(handles.map((handle) => handle.close()));
    rmSync(folder, { recursive: true, force: true });
  });

  function hold() {
    const held = Promise.withResolvers<void>();
    releases.push(held.resolve);
    return held;
  }

  function rig() {
    const boundary = nativeBoundary();
    const batches: FolderEvent[][] = [];
    const errors: unknown[] = [];
    const signalled: Array<{ kind: RawEventKind; relPath: string; token: RelevanceToken }> = [];
    const settled: Array<{ token: RelevanceToken; verdict: 'relevant' | 'irrelevant' }> = [];
    let overflows = 0;
    const batchWaiters: Array<{
      matches: (batch: readonly FolderEvent[]) => boolean;
      resolve: () => void;
    }> = [];
    const intake: WatcherIntake = {
      signal(kind, relPath) {
        const next = signalled.length + 1;
        const token: RelevanceToken = { generation: next, observedAtMs: next };
        signalled.push({ kind, relPath, token });
        return token;
      },
      settle(tokens, verdict) {
        for (const token of tokens) settled.push({ token, verdict });
      },
      overflow() {
        overflows++;
      },
    };
    const base = {
      folder,
      router: nameRouter,
      holdbackMs: 0,
      createIgnored: () => () => false,
      onRescan: () => {},
      intake,
      onBatch: (batch: readonly FolderEvent[]) => {
        batches.push([...batch]);
        for (const waiter of batchWaiters) if (waiter.matches(batch)) waiter.resolve();
      },
      onAssetTouch: () => {},
      onError: (error: unknown) => {
        errors.push(error);
      },
    };
    return {
      base,
      boundary,
      batches,
      signalled,
      settled,
      errors,
      overflows: () => overflows,
      nextBatch(matches: (batch: readonly FolderEvent[]) => boolean) {
        const result = Promise.withResolvers<void>();
        batchWaiters.push({ matches, resolve: result.resolve });
        return result.promise;
      },
      async start(config: FolderWatcherConfig = base) {
        const handle = await startFolderWatcherWithBackend(config, {
          kind: 'native',
          subscribe: boundary.subscribe,
        });
        handles.push(handle);
        return handle;
      },
    };
  }

  test('ignore refresh readmits and excludes descendants before intake or document reads', async ({
    signal,
  }) => {
    mkdirSync(join(folder, 'private', 'nested'), { recursive: true });
    writeFileSync(join(folder, 'private', 'nested', 'note.md'), 'withheld');
    writeFileSync(join(folder, 'control.md'), 'control-one');
    const fixture = rig();
    let excluded = true;
    let rescans = 0;
    const reads: string[] = [];
    const handle = await fixture.start({
      ...fixture.base,
      createIgnored: () => {
        const snapshot = excluded;
        return (path, _absolute, directory) => snapshot && directory === true && path === 'private';
      },
      onRescan: () => {
        rescans++;
      },
      readDocument: async (relPath) => {
        reads.push(relPath);
        return { target: await resolveDocTarget(folder, relPath) };
      },
    });
    const first = fixture.boundary.latest();
    expect(first.folder).toBe(folder);
    const control = fixture.nextBatch((batch) =>
      batch.some((event) => event.relPath === 'control.md'),
    );
    first.send('change', join('private', 'nested', 'note.md'));
    first.send('change', 'control.md');
    expect(fixture.signalled.map((event) => event.relPath)).toEqual(['control.md']);
    await ownedWait(control, signal);
    expect(reads).toEqual(['control.md']);
    excluded = false;
    expect(await handle.refresh()).toBe(true);
    expect(first.closes).toBe(1);
    expect(rescans).toBe(1);
    const admitted = fixture.boundary.latest();
    writeFileSync(join(folder, 'private', 'nested', 'note.md'), 'readmitted');
    const readmitted = fixture.nextBatch((batch) =>
      batch.some((event) => 'content' in event && event.content === 'readmitted'),
    );
    admitted.send('change', join('private', 'nested', 'note.md'));
    await ownedWait(readmitted, signal);
    excluded = true;
    expect(await handle.refresh()).toBe(true);
    expect(admitted.closes).toBe(1);
    expect(rescans).toBe(2);
    writeFileSync(join(folder, 'private', 'nested', 'note.md'), 'withheld-again');
    writeFileSync(join(folder, 'control.md'), 'control-two');
    const final = fixture.nextBatch((batch) =>
      batch.some((event) => 'content' in event && event.content === 'control-two'),
    );
    admitted.send('change', join('private', 'nested', 'note.md'));
    fixture.boundary.latest().send('change', join('private', 'nested', 'note.md'));
    fixture.boundary.latest().send('change', 'control.md');
    await ownedWait(final, signal);
    await handle.close();
    expect(reads).toEqual(['control.md', 'private/nested/note.md', 'control.md']);
    expect(fixture.signalled.map((event) => event.relPath)).toEqual(reads);
    expect(
      fixture.batches
        .flat()
        .filter((event) => 'content' in event)
        .map((event) => event.content),
    ).toEqual(['control-one', 'readmitted', 'control-two']);
    expect(fixture.errors).toEqual([]);
  });

  test('native updates signal synchronously and coalesce with every relevance token', async ({
    signal,
  }) => {
    const fixture = rig();
    const handle = await fixture.start();
    writeFileSync(join(folder, 'busy.md'), 'latest bytes');
    const batch = fixture.nextBatch((events) =>
      events.some((event) => event.relPath === 'busy.md'),
    );
    fixture.boundary.latest().send('rename', 'busy.md');
    fixture.boundary.latest().send('change', 'busy.md');
    fixture.boundary.latest().send('change', 'busy.md');
    expect(fixture.signalled.map((event) => event.kind)).toEqual(['add', 'change', 'change']);
    expect(fixture.batches).toEqual([]);
    await ownedWait(batch, signal);
    await handle.close();
    expect(fixture.batches.flat()).toMatchObject([
      {
        kind: 'change',
        relPath: 'busy.md',
        content: 'latest bytes',
        signals: fixture.signalled.map((event) => event.token),
      },
    ]);
    expect(fixture.settled).toEqual(
      fixture.signalled.map((event) => ({ token: event.token, verdict: 'relevant' })),
    );
  });

  test('known directory deletion reaches the shared pipeline as directory and child deletions', async ({
    signal,
  }) => {
    mkdirSync(join(folder, 'nested', 'child'), { recursive: true });
    writeFileSync(join(folder, 'nested', 'child', 'note.md'), 'known');
    const fixture = rig();
    const handle = await fixture.start();
    const batch = fixture.nextBatch((events) =>
      events.some((event) => event.kind === 'unlinkDir' && event.relPath === 'nested'),
    );
    rmSync(join(folder, 'nested'), { recursive: true });
    fixture.boundary.latest().send('rename', join('nested'));
    expect(fixture.signalled.map((event) => `${event.kind}:${event.relPath}`)).toEqual([
      'unlink:nested/child/note.md',
      'unlinkDir:nested/child',
      'unlinkDir:nested',
    ]);
    await ownedWait(batch, signal);
    await handle.close();
    expect(fixture.batches.flat().map((event) => `${event.kind}:${event.relPath}`)).toEqual([
      'unlink:nested/child/note.md',
      'unlinkDir:nested/child',
      'unlinkDir:nested',
    ]);
    expect(fixture.errors).toEqual([]);
  });

  test.for([
    ['deleted and reported as a rename of its own path', 'delete', 'root-rename'],
    ['moved away and then changed inside', 'move', 'inner-change'],
    ['gone when its watch fails', 'delete', 'watch-failure'],
    ['moved away quietly and then refreshed', 'move', 'refresh'],
    ['deleted and recreated before its own rename arrives', 'replace', 'root-rename'],
  ] as const)(
    'a folder %s is let go of at that signal and reported gone once, with no watcher error',
    async ([, change, via], { signal }) => {
      writeFileSync(join(folder, 'note.md'), 'kept');
      const fixture = rig();
      let reportedGone = 0;
      let rescans = 0;
      const handle = await fixture.start({
        ...fixture.base,
        onRescan: () => {
          rescans++;
        },
        onFolderGone: () => {
          reportedGone++;
        },
      });
      const native = fixture.boundary.latest();
      if (change === 'move') {
        const away = `${folder}-away`;
        onTestFinished(() => rmSync(away, { recursive: true, force: true }));
        renameSync(folder, away);
      } else {
        rmSync(folder, { recursive: true });
        if (change === 'replace') mkdirSync(folder);
      }
      if (via === 'watch-failure')
        native.fail(
          Object.assign(new Error('EPERM: operation not permitted, watch'), { code: 'EPERM' }),
        );
      else if (via === 'refresh') await ownedWait(handle.refresh(), signal);
      else
        for (let repeat = 0; repeat < 3; repeat++) {
          if (via === 'root-rename') native.send('rename', native.folder);
          else native.send('change', 'note.md');
        }
      await nextTurn();
      const releasedBeforeClose = native.closes;
      await ownedWait(handle.close(), signal);
      expect({
        reportedGone,
        releasedBeforeClose,
        rescans,
        signalled: fixture.signalled,
        errors: fixture.errors,
      }).toEqual({
        reportedGone: 1,
        releasedBeforeClose: 1,
        rescans: 0,
        signalled: [],
        errors: [],
      });
    },
  );

  test('a watch failure on a folder that is still there is reported once as a watcher error and the folder is kept', async ({
    signal,
  }) => {
    const fixture = rig();
    const reported: Array<{ error: unknown; context: string }> = [];
    let reportedGone = 0;
    const handle = await fixture.start({
      ...fixture.base,
      onError: (error, context) => {
        reported.push({ error, context });
      },
      onFolderGone: () => {
        reportedGone++;
      },
    });
    const native = fixture.boundary.latest();
    const failure = Object.assign(new Error('EMFILE: too many open files, watch'), {
      code: 'EMFILE',
    });
    native.fail(failure);
    await nextTurn();
    const releasedBeforeClose = native.closes;
    await ownedWait(handle.close(), signal);
    expect({ reported, reportedGone, releasedBeforeClose }).toEqual({
      reported: [{ error: failure, context: 'watcher' }],
      reportedGone: 0,
      releasedBeforeClose: 0,
    });
  });

  test('in-flight paths count against overflow and close joins a held batch before settling', async ({
    signal,
  }) => {
    for (const name of ['first', 'second', 'third', 'fourth'])
      writeFileSync(join(folder, `${name}.md`), name);
    const fixture = rig();
    const release = hold();
    const entered = Promise.withResolvers<void>();
    const delivered: string[] = [];
    const handle = await fixture.start({
      ...fixture.base,
      maxPendingPaths: 3,
      onBatch: async (batch) => {
        entered.resolve();
        await release.promise;
        delivered.push(...batch.map((event) => event.relPath));
      },
    });
    const native = fixture.boundary.latest();
    for (const name of ['first', 'second']) native.send('change', `${name}.md`);
    await ownedWait(entered.promise, signal);
    native.send('change', join('third.md'));
    expect(fixture.overflows()).toBe(0);
    native.send('change', join('fourth.md'));
    expect(fixture.overflows()).toBe(1);
    const third = fixture.signalled[2]?.token;
    const fourth = fixture.signalled[3]?.token;
    expect(fixture.settled).toContainEqual({ token: third, verdict: 'relevant' });
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    await nextTurn();
    expect.soft(closed).toBe(false);
    release.resolve();
    await ownedWait(closing, signal);
    expect(delivered).toEqual(['first.md', 'second.md']);
    expect(fixture.settled).toContainEqual({ token: fourth, verdict: 'relevant' });
    expect(fixture.settled).toHaveLength(4);
    expect(fixture.errors).toEqual([]);
  });

  test('close joins an active document read and ignores callbacks after logical native closure', async ({
    signal,
  }) => {
    writeFileSync(join(folder, 'note.md'), 'held bytes');
    const fixture = rig();
    const release = hold();
    const entered = Promise.withResolvers<void>();
    const handle = await fixture.start({
      ...fixture.base,
      readDocument: async (relPath) => {
        entered.resolve();
        await release.promise;
        return { target: await resolveDocTarget(folder, relPath) };
      },
    });
    const native = fixture.boundary.latest();
    native.send('change', join('note.md'));
    await ownedWait(entered.promise, signal);
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    await nextTurn();
    expect.soft(closed).toBe(false);
    release.resolve();
    await ownedWait(closing, signal);
    expect(native.closes).toBe(1);
    expect(fixture.batches.flat()).toMatchObject([
      { kind: 'change', relPath: 'note.md', content: 'held bytes' },
    ]);
    expect(fixture.settled).toHaveLength(1);
    native.send('change', 'note.md');
    native.send('change', null);
    native.rescan();
    expect(fixture.signalled).toHaveLength(1);
    expect(fixture.overflows()).toBe(0);
    expect(fixture.errors).toEqual([]);
  });

  test('close joins an active recovery rescan and retires late loss notifications', async ({
    signal,
  }) => {
    const fixture = rig();
    const release = hold();
    const entered = Promise.withResolvers<void>();
    let rescans = 0;
    const handle = await fixture.start({
      ...fixture.base,
      createIgnored: () => () => false,
      onRescan: async () => {
        rescans++;
        entered.resolve();
        await release.promise;
      },
    });
    const native = fixture.boundary.latest();
    native.send('change', null);
    await ownedWait(entered.promise, signal);
    expect(fixture.overflows()).toBe(1);
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    native.send('change', null);
    native.rescan();
    await nextTurn();
    expect.soft(closed).toBe(false);
    release.resolve();
    await ownedWait(closing, signal);
    expect(rescans).toBe(1);
    expect(fixture.overflows()).toBe(1);
    expect(native.closes).toBe(1);
    expect(fixture.errors).toEqual([]);
  });
  test.for(['complete', 'close', 'changed-policy', 'close-before-work'] as const)(
    'repeated native losses wait for the previous authoritative pass cost, then %s',
    async (outcome, { signal }) => {
      const fixture = rig();
      const release = hold();
      const first = Promise.withResolvers<void>();
      const second = Promise.withResolvers<void>();
      let rescans = 0;
      let excluded = outcome === 'changed-policy';
      mkdirSync(join(folder, 'private'));
      const handle: Awaited<ReturnType<typeof fixture.start>> = await fixture.start({
        ...fixture.base,
        createIgnored: () => {
          const snapshot = excluded;
          return (path, _absolute, directory) =>
            snapshot && directory === true && path === 'private';
        },
        onRescan: async () => {
          rescans++;
          if (rescans === 1) {
            if (outcome === 'changed-policy') expect(await handle.refresh()).toBe(true);
            first.resolve();
            await release.promise;
          } else second.resolve();
        },
      });
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      try {
        excluded = false;
        const native = fixture.boundary.latest();
        native.rescan();
        await ownedWait(first.promise, signal);
        await vi.advanceTimersByTimeAsync(20);
        if (outcome === 'close-before-work') {
          release.resolve();
          await nextTurn();
          await nextTurn();
          fixture.boundary.latest().rescan();
          let closed = false;
          const closing = handle.close().then(() => {
            closed = true;
          });
          await nextTurn();
          await nextTurn();
          expect(closed).toBe(true);
          await closing;
          expect(rescans).toBe(1);
          return;
        }
        for (let i = 0; i < 20; i++) fixture.boundary.latest().rescan();
        release.resolve();
        await nextTurn();
        await nextTurn();
        expect(rescans).toBe(1);
        await vi.advanceTimersByTimeAsync(399);
        expect(rescans).toBe(1);
        if (outcome === 'close') {
          await handle.close();
          await vi.advanceTimersByTimeAsync(1);
          expect(rescans).toBe(1);
        } else {
          await vi.advanceTimersByTimeAsync(1);
          await ownedWait(second.promise, signal);
          expect(rescans).toBe(2);
        }
        expect(fixture.errors).toEqual([]);
      } finally {
        release.resolve();
        await vi.runAllTimersAsync();
        await handle.close();
        vi.useRealTimers();
      }
    },
  );

  test('recovery preserves a loss received during a scan and yields before the follow-up scan', async ({
    signal,
  }) => {
    const fixture = rig();
    const release = hold();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const order: string[] = [];
    let rescans = 0;
    const handle = await fixture.start({
      ...fixture.base,
      onRescan: async () => {
        rescans++;
        order.push(`rescan-${rescans}`);
        if (rescans === 1) {
          first.resolve();
          await release.promise;
        } else second.resolve();
      },
    });
    const native = fixture.boundary.latest();
    native.rescan();
    await ownedWait(first.promise, signal);
    native.rescan();
    const turn = nextTurn().then(() => {
      order.push('outside-turn');
    });
    release.resolve();
    await ownedWait(second.promise, signal);
    await turn;
    await handle.close();
    expect(order).toEqual(['rescan-1', 'outside-turn', 'rescan-2']);
    expect(fixture.overflows()).toBe(2);
    expect(fixture.errors).toEqual([]);
  });

  test('a failed recovery scan still runs the follow-up scan a loss received during it requested', async ({
    signal,
  }) => {
    const fixture = rig();
    const release = hold();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const failure = new Error('the reconcile behind the first scan failed');
    let rescans = 0;
    const handle = await fixture.start({
      ...fixture.base,
      onRescan: async () => {
        rescans++;
        if (rescans === 1) {
          first.resolve();
          await release.promise;
          throw failure;
        }
        second.resolve();
      },
    });
    try {
      const native = fixture.boundary.latest();
      native.rescan();
      await ownedWait(first.promise, signal);
      native.rescan();
      release.resolve();
      await ownedWait(second.promise, signal);
      expect(rescans).toBe(2);
      expect(fixture.overflows()).toBe(2);
      expect(fixture.errors).toEqual([failure]);
    } finally {
      release.resolve();
      await handle.close();
    }
  });
});

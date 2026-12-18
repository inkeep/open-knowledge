import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { probeCaseInsensitiveTmp } from '../case-insensitive-tmp.test-helper.ts';
import { CustodyStore } from '../custody-store.ts';
import { directoryIdentity, encodeFsIdentity } from '../fs-identity.ts';
import type { FolderBindingManagerDeps, FolderTrashAnswer } from './folder-bindings.ts';
import {
  answerCommand,
  authState,
  FakeHost,
  type Harness,
  lastCommand,
  makeHarness,
  PRINCIPAL_A,
  settle,
  URL_A,
  URL_SYNCED,
} from './folder-bindings-harness.test-helper.ts';

test('removing a folder from an unbound brain returns not-bound', async () => {
  const h = makeHarness();
  expect(await h.manager.remove(URL_A, 'request', '/previous')).toMatchObject({
    ok: false,
    reason: 'not-bound',
  });
});

function boundFolder(overrides: Partial<FolderBindingManagerDeps> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'remove-folder-')));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'notes');
  mkdirSync(folder);
  const identity = directoryIdentity(folder);
  if (identity === null) throw new Error('missing fixture directory');
  const custody = CustodyStore.open(join(root, 'custody.db'));
  try {
    const safety = custody.safetyFor('ws-1');
    safety.create({ serverUrl: URL_A, workspaceId: 'ws-1', principalId: PRINCIPAL_A });
    safety.writeRoot(folder, encodeFsIdentity(identity));
  } finally {
    custody.close();
  }
  const h = makeHarness({
    stateDirFor: async () => root,
    custodyState: async () => 'present',
    ...overrides,
  });
  h.bindings.push({ projectUrl: URL_A, folder, principalId: PRINCIPAL_A });
  return { h, folder, root };
}

test('removal requires a confirmed account and leaves the running binding alone', async () => {
  const moveFolderToTrash = vi.fn(
    async () => ({ ok: false, reason: 'permission-denied' }) as const,
  );
  const { h, folder } = boundFolder({ moveFolderToTrash });
  await h.manager.resumeForBrain(URL_A);
  const [host] = h.hosts;
  expect(host?.lastInit?.folder).toBe(folder);
  const bindings = structuredClone(h.bindings);
  h.credential.value = null;

  const result = await h.manager.remove(URL_A, 'request', folder);
  expect(result).toMatchObject({
    ok: false,
    reason: 'signed-out',
    message: expect.stringMatching(/sign in/i),
  });
  expect(host?.received).not.toContainEqual({ type: 'shutdown' });
  expect(host?.killed).toBe(false);
  expect(moveFolderToTrash).not.toHaveBeenCalled();
  expect(h.bindings).toEqual(bindings);
  expect(h.retired).toEqual([]);
});

test('an exited folder is moved before its binding is retired and its sync state is kept', async () => {
  let exited = false;
  const { h, folder, root } = boundFolder({
    moveFolderToTrash: async (question) => {
      expect(exited).toBe(true);
      renameSync(question.folder, join(root, 'moved'));
      expect(question.folder).toBe(folder);
      expect(h.bindings).toHaveLength(1);
      expect(h.retired).toEqual([]);
      return { ok: true };
    },
  });
  await h.manager.resumeForBrain(URL_A);
  const host = h.hosts[0];
  if (!host) throw new Error('sync did not start');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  const removing = h.manager.remove(URL_A, 'request', folder);
  await vi.advanceTimersByTimeAsync(0);
  expect(host.received).toContainEqual({ type: 'shutdown' });
  expect(h.retired).toEqual([]);
  exited = true;
  host.exit();
  expect(await removing).toEqual({ ok: true });
  expect(h.bindings).toEqual([]);
  expect(h.retired).toMatchObject([{ folder, cause: 'removed' }]);
  expect(h.disabledCustody).toMatchObject([{ cause: 'removed' }]);
  await expect(h.manager.retiredFolders(URL_A)).resolves.toMatchObject([
    { folder, cause: 'removed', sync: 'off' },
  ]);
  renameSync(join(root, 'moved'), folder);
  h.deps.promptFolder = async () => folder;
  h.deps.folderState = () => 'exists-nonempty';
  expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder });
  expect(h.reenabledCustody).toEqual([
    { stateDir: root, workspaceId: 'ws-1', principalId: PRINCIPAL_A },
  ]);
  expect(h.retired).toEqual([]);
});

function controlStopTime() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
}

test.each(['absent', 'file', 'replaced', 'identity unavailable'] as const)(
  'folder-missing for %s leaves the live binding alone',
  async (kind) => {
    const { h, folder, root } = boundFolder();
    await h.manager.resumeForBrain(URL_A);
    const host = h.hosts[0];
    expect(host?.lastInit?.folder).toBe(folder);
    if (kind === 'identity unavailable') rmSync(join(root, 'custody.db'));
    else {
      renameSync(folder, join(root, 'original'));
      if (kind === 'file') writeFileSync(folder, 'other');
      if (kind === 'replaced') mkdirSync(folder);
    }
    expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
      ok: false,
      reason: 'folder-missing',
    });
    expect(host?.received).not.toContainEqual({ type: 'shutdown' });
    expect(h.manager.getState(URL_A)?.folder).toBe(folder);
  },
);

test.each([
  ['permission-denied', 'trash-refused'],
  ['system-error', 'trash-refused'],
  ['not-found', 'folder-missing'],
  ['path-escape', 'error'],
] as const)(
  '%s from the move returns %s and restores the running binding',
  async (reason, expected) => {
    const { h, folder } = boundFolder({
      moveFolderToTrash: async () => ({ ok: false, reason, detail: 'system detail' }),
    });
    await h.manager.resumeForBrain(URL_A);
    controlStopTime();
    const result = h.manager.remove(URL_A, 'request', folder);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual({ ok: false, reason: expected, message: 'system detail' });
    expect(h.hosts.map((host) => host.lastInit?.folder)).toEqual([folder, folder]);
    expect(h.retired).toEqual([]);
    expect(h.disabledCustody).toEqual([]);
  },
);

class LateExitHost extends FakeHost {
  override kill() {
    this.killed = true;
    return true;
  }
}

test('Cloud deletion waits for confirmed sync exit and refuses a concurrent rebind', async () => {
  const host = new LateExitHost();
  const { h, folder } = boundFolder({ forkHost: () => host });
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  const deleting = Promise.withResolvers<void>();
  const done = Promise.withResolvers<string>();
  const request = vi.fn(() => {
    deleting.resolve();
    return done.promise;
  });
  const result = target.withSyncOff(request, new AbortController().signal, (reason) => reason);
  await vi.advanceTimersByTimeAsync(1);
  expect(host.killed).toBe(true);
  expect(h.retired).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  host.exit();
  await deleting.promise;
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
  const retry = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  expect(retry.folder).toBe(folder);
  expect(await retry.withSyncOff(request, new AbortController().signal, (reason) => reason)).toBe(
    'busy',
  );
  expect(request).toHaveBeenCalledOnce();
  const binding = h.manager.bind(URL_A, 'Notes', folder);
  done.resolve('deleted');
  expect(await result).toBe('deleted');
  expect(h.manager.forBrainDeletion(URL_A, PRINCIPAL_A).folder).toBeNull();
  expect(await binding).toMatchObject({ ok: false, reason: 'unavailable' });
  expect(h.bindings).toEqual([]);
  expect(h.reenabledCustody).toEqual([]);
});

test('Cloud deletion stops before retiring a binding if the sync exit never arrives', async () => {
  const host = new LateExitHost();
  const { h, folder } = boundFolder({ forkHost: () => host });
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  const request = vi.fn(async () => 'deleted');
  const result = target.withSyncOff(request, new AbortController().signal, (reason) => reason);
  await vi.advanceTimersByTimeAsync(2001);
  expect(await result).toBe('not-stopped');
  expect(request).not.toHaveBeenCalled();
  expect(h.retired).toEqual([]);
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
});

test('cancellation while sync is stopping keeps the binding and prevents Cloud deletion', async () => {
  const { h, folder } = boundFolder();
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  const abort = new AbortController();
  const request = vi.fn(async () => 'deleted');
  const result = target.withSyncOff(request, abort.signal, (reason) => reason);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.hosts[0]?.received).toContainEqual({ type: 'shutdown' });
  abort.abort();
  h.hosts[0]?.exit();
  await expect(result).rejects.toThrow(abort.signal.reason);
  expect(request).not.toHaveBeenCalled();
  expect(h.retired).toEqual([]);
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
});

test('Cloud deletion stops on a failed registry write and a later delete finishes the pending cleanup', async () => {
  const { h, folder } = boundFolder();
  vi.spyOn(h.deps, 'forgetBinding').mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  const request = vi.fn(async () => 'deleted');
  const remove = () =>
    h.manager
      .forBrainDeletion(URL_A, PRINCIPAL_A)
      .withSyncOff(request, new AbortController().signal, (reason) => reason);
  expect(await remove()).toBe('cleanup-failed');
  expect(request).not.toHaveBeenCalled();
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
  expect(h.manager.getState(URL_A)).toBeNull();
  expect(h.bindings).toMatchObject([{ folder }]);
  expect(await remove()).toBe('deleted');
  expect(request).toHaveBeenCalledOnce();
  expect(h.bindings).toEqual([]);
});

test('a retirement left by a failed rollback cannot bypass a live sync child', async () => {
  const { h } = boundFolder();
  await h.manager.resumeForBrain(URL_A);
  const [host] = h.hosts;
  if (!host) throw new Error('sync did not start');
  controlStopTime();
  h.deps.retiredBindings.forget = () => {
    throw new Error('registry unavailable');
  };
  const turnOff = h.manager.turnOff(URL_A);
  await vi.advanceTimersByTimeAsync(0);
  host.send({ type: 'shutdown-pending' });
  await vi.advanceTimersByTimeAsync(2);
  expect(await turnOff).toMatchObject({ ok: false, reason: 'stop-refused' });
  expect(h.retired).toHaveLength(1);
  const request = vi.fn(async () => 'deleted');
  const deletion = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  const result = await deletion.withSyncOff(
    request,
    new AbortController().signal,
    (reason) => reason,
  );
  host.send({ type: 'stopped' });
  host.exit();
  expect(result).toBe('not-stopped');
  expect(request).not.toHaveBeenCalled();
  expect(h.bindings).toHaveLength(1);
});

test('a first binding completed during selection blocks a queued Cloud delete', async () => {
  const choosing = Promise.withResolvers<void>();
  const picked = Promise.withResolvers<string>();
  const h = makeHarness({
    promptFolder: () => {
      choosing.resolve();
      return picked.promise;
    },
  });
  const binding = h.manager.bind(URL_A, 'Notes');
  await choosing.promise;
  const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  const request = vi.fn(async () => 'deleted');
  const result = target.withSyncOff(request, new AbortController().signal, (reason) => reason);
  picked.resolve('/chosen/Notes');
  expect(await binding).toEqual({ ok: true, folder: '/chosen/Notes' });
  expect(await result).toBe('changed');
  expect(request).not.toHaveBeenCalled();
  expect(h.bindings).toMatchObject([{ folder: '/chosen/Notes' }]);
});

test('Cloud deletion without a binding refuses a competing first bind or delete', async () => {
  const h = makeHarness();
  const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
  expect(target.folder).toBeNull();
  const deleting = Promise.withResolvers<void>();
  const done = Promise.withResolvers<string>();
  const request = vi.fn(() => {
    deleting.resolve();
    return done.promise;
  });
  const result = target.withSyncOff(request, new AbortController().signal, (reason) => reason);
  await deleting.promise;
  const binding = h.manager.bind(URL_A, 'Notes');
  const other = h.manager
    .forBrainDeletion(URL_A, PRINCIPAL_A)
    .withSyncOff(request, new AbortController().signal, (reason) => reason);
  done.resolve('deleted');
  expect(await result).toBe('deleted');
  expect(await other).toBe('busy');
  expect(request).toHaveBeenCalledOnce();
  expect(await binding).toMatchObject({ ok: false, reason: 'unavailable' });
  expect(h.bindings).toEqual([]);
});

test.each(['file', 'dangling link', 'identity unavailable'] as const)(
  'Cloud deletion distinguishes %s from a missing folder',
  async (which) => {
    const { h, folder, root } = boundFolder();
    const target = h.manager.forBrainDeletion(URL_A, PRINCIPAL_A);
    const result = await target.withSyncOff(
      async () => {
        if (which === 'identity unavailable') rmSync(join(root, 'custody.db'));
        else {
          renameSync(folder, join(root, 'original'));
          if (which === 'file') writeFileSync(folder, 'other');
          else symlinkSync(join(root, 'absent'), folder, 'junction');
        }
        return target.probe();
      },
      new AbortController().signal,
      (reason) => {
        throw new Error(reason);
      },
    );
    expect(result).toBe(which === 'identity unavailable' ? 'unknown' : 'changed');
  },
);

test('an overdue stop holds the move until the killed process exits', async () => {
  const host = new LateExitHost();
  const answer = Promise.withResolvers<FolderTrashAnswer>();
  const move = vi.fn(() => answer.promise);
  const forkHost = vi.fn(() => host);
  const { h, folder } = boundFolder({ forkHost, moveFolderToTrash: move });
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const result = h.manager.remove(URL_A, 'request', folder);
  await vi.advanceTimersByTimeAsync(1);
  expect(host.killed).toBe(true);
  expect(move).not.toHaveBeenCalled();
  host.exit();
  await vi.advanceTimersByTimeAsync(0);
  expect(move).toHaveBeenCalledOnce();
  expect(forkHost).toHaveBeenCalledOnce();
  answer.resolve({ ok: true });
  expect(await result).toEqual({ ok: true });
});

test('a folder replaced during shutdown is not moved and sync resumes', async () => {
  const move = vi.fn(
    async (): Promise<FolderTrashAnswer> => ({ ok: false, reason: 'system-error' }),
  );
  const host = new LateExitHost();
  const resumed = new FakeHost();
  const { h, folder, root } = boundFolder({
    moveFolderToTrash: move,
    forkHost: vi.fn(() => resumed).mockReturnValueOnce(host),
  });
  await h.manager.resumeForBrain(URL_A);
  expect(host.lastInit?.folder).toBe(folder);
  controlStopTime();
  const removal = h.manager.remove(URL_A, 'request', folder);
  await vi.advanceTimersByTimeAsync(1);
  expect(host.received).toContainEqual({ type: 'shutdown' });
  expect(host.killed).toBe(true);
  renameSync(folder, join(root, 'moved-away'));
  mkdirSync(folder);
  host.exit();
  expect(await removal).toEqual({
    ok: false,
    reason: 'folder-missing',
    message: 'The recorded folder could not be identified.',
  });
  expect(move).not.toHaveBeenCalled();
  expect(h.retired).toEqual([]);
  expect(h.bindings).toMatchObject([{ projectUrl: URL_A, folder }]);
  expect(resumed.lastInit?.folder).toBe(folder);
});

test('error after the post-kill bound restores sync without moving the folder', async () => {
  const hosts: LateExitHost[] = [];
  const { h, folder } = boundFolder({
    forkHost: () => {
      const host = new LateExitHost();
      hosts.push(host);
      return host;
    },
    moveFolderToTrash: async () => {
      throw new Error('unexpected move');
    },
  });
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const result = h.manager.remove(URL_A, 'request', folder);
  await vi.advanceTimersByTimeAsync(1);
  expect(hosts[0]?.killed).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(await result).toMatchObject({
    ok: false,
    reason: 'error',
    message: expect.stringContaining('did not exit'),
  });
  expect(hosts.map((host) => host.lastInit?.folder)).toEqual([folder, folder]);
  expect(h.retired).toEqual([]);
});

test('stop-refused keeps retention until shutdown settles on the same binding', async () => {
  const { h, folder } = boundFolder();
  await h.manager.resumeForBrain(URL_A);
  const host = h.hosts[0];
  if (!host) throw new Error('sync did not start');
  controlStopTime();
  const result = h.manager.remove(URL_A, 'request', folder);
  await vi.advanceTimersByTimeAsync(0);
  host.send({ type: 'shutdown-pending' });
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toMatchObject({
    ok: false,
    reason: 'stop-refused',
    message: expect.stringContaining(
      'Cloud sync cannot stop while recovery storage is unavailable.',
    ),
  });
  expect(host.killed).toBe(false);
  expect(h.retired).toEqual([]);
  await expect(h.manager.resumeForBrain(URL_A)).rejects.toThrow('Cloud sync cannot stop');
  host.send({ type: 'shutdown-settled' });
  await vi.advanceTimersByTimeAsync(1);
  expect(h.hosts.map((host) => host.lastInit?.folder)).toEqual([folder, folder]);
});

test('moved-not-turned-off leaves the missing folder bound and turn-off available', async () => {
  const { h, folder } = boundFolder({
    moveFolderToTrash: async () => {
      renameSync(folder, `${folder}-moved`);
      return { ok: true };
    },
  });
  const retire = h.deps.retiredBindings.retire;
  h.deps.retiredBindings.retire = () => {
    throw new Error('registry full');
  };
  expect(await h.manager.remove(URL_A, 'request', folder)).toEqual({
    ok: false,
    reason: 'moved-not-turned-off',
    message: 'registry full',
  });
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
  h.deps.retiredBindings.retire = retire;
  await h.manager.unbind(URL_A);
  expect(h.manager.getState(URL_A)).toBeNull();
});

test('a folder whose sync was turned off moves to the Trash and is recorded as removed', async () => {
  const moved: string[] = [];
  const { h, folder } = boundFolder({
    moveFolderToTrash: async (question) => {
      moved.push(question.folder);
      return { ok: true };
    },
  });
  expect(await h.manager.turnOff(URL_A)).toEqual({ ok: true });
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);

  expect(await h.manager.remove(URL_A, 'request', folder)).toEqual({ ok: true });

  expect(moved).toEqual([folder]);
  await expect(h.manager.retiredFolders(URL_A)).resolves.toMatchObject([
    { folder, cause: 'removed', sync: 'off' },
  ]);
});

test('a turned-off folder moves only when it is the folder this brain synced last, still in place', async () => {
  const move = vi.fn(async (): Promise<FolderTrashAnswer> => ({ ok: true }));
  const { h, folder, root } = boundFolder({ moveFolderToTrash: move });
  expect(await h.manager.turnOff(URL_A)).toEqual({ ok: true });

  expect(await h.manager.remove(URL_A, 'request', join(root, 'elsewhere'))).toMatchObject({
    ok: false,
    reason: 'folder-changed',
  });
  renameSync(folder, join(root, 'original'));
  mkdirSync(folder);
  expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
    ok: false,
    reason: 'folder-missing',
  });
  rmSync(folder, { recursive: true });
  renameSync(join(root, 'original'), folder);
  const [turnedOff] = h.retired;
  if (turnedOff === undefined) throw new Error('the turn-off was not recorded');
  h.retired.splice(0, 1, { ...turnedOff, cause: 'changed-folder' });
  expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
    ok: false,
    reason: 'not-bound',
  });

  expect(move).not.toHaveBeenCalled();
});

test('a folder whose sync another account turned off is not moved to the Trash', async () => {
  const move = vi.fn(async (): Promise<FolderTrashAnswer> => ({ ok: true }));
  const { h, folder } = boundFolder({ moveFolderToTrash: move });
  expect(await h.manager.turnOff(URL_A)).toEqual({ ok: true });
  h.principal.value = 'principal-b';

  expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
    ok: false,
    reason: 'not-bound',
  });

  expect(move).not.toHaveBeenCalled();
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
});

test('a recorded retirement still succeeds when forgetting the live binding fails', async () => {
  const { h, folder } = boundFolder({
    moveFolderToTrash: async () => ({ ok: true }),
    forgetBinding: () => {
      throw new Error('registry full');
    },
  });
  await h.manager.resumeForBrain(URL_A);
  expect(h.events.at(-1)?.state?.folder).toBe(folder);
  expect(await h.manager.remove(URL_A, 'request', folder)).toEqual({ ok: true });
  expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null });
  expect(h.retired).toMatchObject([{ folder, cause: 'removed' }]);
  expect(h.manager.getState(URL_A)).toBeNull();
});

test('a second removal returns busy while the first question is open', async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<FolderTrashAnswer>();
  const { h, folder } = boundFolder({
    moveFolderToTrash: () => {
      asked.resolve();
      return answer.promise;
    },
  });
  const first = h.manager.remove(URL_A, 'first', folder);
  await asked.promise;
  expect(await h.manager.remove(URL_A, 'second', folder)).toMatchObject({
    ok: false,
    reason: 'busy',
  });
  answer.resolve({ ok: false, reason: 'system-error', detail: 'refused' });
  expect(await first).toMatchObject({ ok: false, reason: 'trash-refused' });
  expect(h.hosts).toHaveLength(0);
});

test('sign-in waits for a removal to finish before resuming a parked folder', async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<FolderTrashAnswer>();
  const { h, folder } = boundFolder({
    moveFolderToTrash: () => {
      asked.resolve();
      return answer.promise;
    },
  });
  const credential = h.credential.value;
  h.credential.value = null;
  await h.manager.resumeForBrain(URL_A);
  expect(h.manager.getState(URL_A)?.pauseReason).toBe('signed-out');
  h.credential.value = credential;
  const first = h.manager.remove(URL_A, 'request', folder);
  await asked.promise;
  controlStopTime();
  for (const listener of h.authListeners) listener(authState('authenticated'));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.hosts).toHaveLength(0);
  answer.resolve({ ok: false, reason: 'system-error' });
  expect(await first).toMatchObject({ reason: 'trash-refused' });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.hosts.map((host) => host.lastInit?.folder)).toEqual([folder]);
});

test('the admission queue keeps sign-out uploads behind the move', async () => {
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<FolderTrashAnswer>();
  const { h, folder } = boundFolder({
    moveFolderToTrash: () => {
      asked.resolve();
      return answer.promise;
    },
  });
  h.deps.persistUndrained(URL_A, folder, true);
  const first = h.manager.remove(URL_A, 'request', folder);
  await asked.promise;
  controlStopTime();
  const ending = h.manager.endUploadsForSignOut(URL_A, 'discard');
  await vi.advanceTimersByTimeAsync(0);
  expect(h.hosts).toHaveLength(0);
  answer.resolve({ ok: false, reason: 'system-error' });
  expect(await first).toMatchObject({ reason: 'trash-refused' });
  await vi.advanceTimersByTimeAsync(0);
  const host = h.hosts[0];
  if (!host) throw new Error('queued sign-out did not resume the bound folder');
  host.send({ type: 'ready' });
  await vi.advanceTimersByTimeAsync(0);
  const command = lastCommand(host);
  expect(command.command).toEqual({ kind: 'end-uploads', mode: 'discard' });
  answerCommand(host, command, 'accepted');
  await ending;
});

test.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
  'folder-missing leaves a directory with unreadable contents bound',
  async () => {
    const { h, folder } = boundFolder({ moveFolderToTrash: async () => ({ ok: true }) });
    chmodSync(folder, 0);
    try {
      expect(() => readdirSync(folder)).toThrow(expect.objectContaining({ code: 'EACCES' }));
      expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
        ok: false,
        reason: 'folder-missing',
      });
      expect(h.manager.getState(URL_A)?.folder).toBe(folder);
    } finally {
      chmodSync(folder, 0o700);
    }
  },
);

test('turn-off reports a refused stop and keeps the synced folder', async () => {
  const { h, folder } = boundFolder();
  await h.manager.resumeForBrain(URL_A);
  const host = h.hosts[0];
  if (!host) throw new Error('sync did not start');
  controlStopTime();
  const turningOff = h.manager.turnOff(URL_A);
  await vi.advanceTimersByTimeAsync(0);
  expect(host.received).toContainEqual({ type: 'shutdown' });
  host.send({ type: 'shutdown-pending' });
  await vi.advanceTimersByTimeAsync(1);
  expect(await turningOff).toMatchObject({ ok: false, reason: 'stop-refused' });
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
  expect(h.retired).toEqual([]);
  expect(host.killed).toBe(false);
  host.send({ type: 'shutdown-settled' });
  await vi.advanceTimersByTimeAsync(1);
  const stopped = h.manager.stopAll();
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
});

test.each(['turnOff', 'unbind'] as const)(
  '%s publishes that sync is off even if the registry cannot forget the folder',
  async (operation) => {
    const { h, folder, root } = boundFolder();
    const registry = join(root, 'folder-bindings.json');
    mkdirSync(registry);
    h.deps.forgetBinding = (brainUrl, retiredFolder) => {
      const remaining = h.bindings.filter(
        (b) => b.projectUrl !== brainUrl || b.folder !== retiredFolder,
      );
      atomicWriteFileSync(registry, JSON.stringify(remaining), { mode: 0o600 });
      h.bindings.splice(0, h.bindings.length, ...remaining);
    };
    await h.manager.resumeForBrain(URL_A);
    expect(h.events.at(-1)?.state?.folder).toBe(folder);
    controlStopTime();
    const answered =
      operation === 'unbind'
        ? expect(h.manager.unbind(URL_A)).rejects.toMatchObject({
            syscall: 'rename',
            dest: registry,
          })
        : expect(h.manager.turnOff(URL_A)).resolves.toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(1);
    await answered;
    expect(h.bindings).toMatchObject([{ folder }]);
    expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
    expect(h.events.at(-1)).toEqual({ projectUrl: URL_A, state: null });
    expect(await h.manager.turnOff(URL_A)).toEqual({ ok: true });
    h.deps.promptFolder = async () => folder;
    expect(await h.manager.bind(URL_A, 'Notes')).toEqual({ ok: true, folder });
    expect(h.retired).toEqual([]);
    expect(h.hosts).toHaveLength(2);
    expect(h.hosts.at(-1)?.lastInit?.folder).toBe(folder);
  },
);

test('confirming a previous folder leaves the currently synced folder running', async () => {
  const moved: string[] = [];
  const { h, folder, root } = boundFolder({
    moveFolderToTrash: async (question) => {
      moved.push(question.folder);
      return { ok: true };
    },
  });
  await h.manager.resumeForBrain(URL_A);
  const host = h.hosts[0];
  expect(host?.lastInit?.folder).toBe(folder);
  const previous = join(root, 'previous');
  const result = await h.manager.remove(URL_A, 'request', previous);
  expect(result).toEqual({
    ok: false,
    reason: 'folder-changed',
    message: expect.any(String),
  });
  if (result.ok) throw new Error('removal was accepted');
  expect(result.message).not.toContain(previous);
  expect(result.message).not.toContain(folder);
  expect(host?.received).not.toContainEqual({ type: 'shutdown' });
  expect(host?.killed).toBe(false);
  expect(moved).toEqual([]);
  expect(h.retired).toEqual([]);
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
});

const PRINCIPAL_B = 'principal-b';
const STAGED_FILE = {
  relPath: 'photo.png',
  sha256: 'a'.repeat(64),
  size: 1,
  mtimeMs: 1,
  inode: '1',
  pagePath: null,
};

function hostFor(h: Harness, folder: string): FakeHost {
  const host = h.hosts.find((forked) => forked.lastInit?.folder === folder);
  if (host === undefined) throw new Error(`no host syncs ${folder}`);
  return host;
}

function shutdowns(host: FakeHost) {
  return host.received.filter((message) => message.type === 'shutdown');
}

test('a brain deleted in Cloud stops its folder and staged uploads, keeps every file, and leaves another brain syncing', async () => {
  const { h, folder, root } = boundFolder({ stateDirFor: async (_brainUrl, at) => `${at}.state` });
  const other = join(root, 'other');
  for (const path of [other, `${folder}.state`]) mkdirSync(path);
  writeFileSync(join(folder, 'draft.md'), 'not uploaded');
  writeFileSync(join(`${folder}.state`, 'pending'), 'not uploaded');
  h.bindings[0] = { projectUrl: URL_A, folder, principalId: PRINCIPAL_A, undrained: true };
  h.bindings.push({ projectUrl: URL_SYNCED, folder: other, principalId: PRINCIPAL_A });
  await h.manager.resumeForBrain(URL_A);
  await h.manager.resumeForBrain(URL_SYNCED);
  const staged = h.manager.ensureStaging(URL_A);
  if (!staged.ok) throw new Error(staged.message);
  await vi.waitFor(() => expect(h.hosts).toHaveLength(3));
  for (const host of h.hosts) settle(host);
  h.deps.handoffs.hold(URL_A, { kind: 'staging', folder: staged.folder }, STAGED_FILE);
  const retiring = h.manager.retireDeletedBrain(URL_A);
  await vi.waitFor(() => {
    expect(shutdowns(hostFor(h, folder))).toHaveLength(1);
    expect(shutdowns(hostFor(h, staged.folder))).toHaveLength(1);
  });
  hostFor(h, folder).exit();
  hostFor(h, staged.folder).exit();
  await retiring;
  expect(h.bindings).toEqual([{ projectUrl: URL_SYNCED, folder: other, principalId: PRINCIPAL_A }]);
  expect(h.retired).toMatchObject([
    { projectUrl: URL_A, folder, stateDir: `${folder}.state`, cause: 'turned-off' },
  ]);
  expect(h.manager.getState(URL_A)).toBeNull();
  expect(readdirSync(folder)).toEqual(['draft.md']);
  expect(readdirSync(`${folder}.state`)).toEqual(['pending']);
  expect(h.recordedRoots.map((kept) => kept.folder)).toEqual([staged.folder]);
  expect(h.handoffStore.value[URL_A]).toHaveLength(1);
  expect(shutdowns(hostFor(h, other))).toEqual([]);
  expect(h.manager.getState(URL_SYNCED)?.phase).toBe('up-to-date');
});

test("a deleted brain turns off every account's folder for it, with nobody signed in", async () => {
  const { h, folder, root } = boundFolder({ stateDirFor: async (_brainUrl, at) => `${at}.state` });
  const theirs = join(root, 'theirs');
  h.bindings.push({ projectUrl: URL_A, folder: theirs, principalId: PRINCIPAL_B });
  h.credential.value = null;
  await h.manager.retireDeletedBrain(URL_A);
  expect(h.bindings).toEqual([]);
  expect(h.retired).toMatchObject([
    { folder, principalId: PRINCIPAL_A, cause: 'turned-off' },
    { folder: theirs, principalId: PRINCIPAL_B, cause: 'turned-off' },
  ]);
  expect(h.disabledCustody.map((target) => target.stateDir)).toEqual([
    `${folder}.state`,
    `${theirs}.state`,
  ]);
});

test("a deleted brain's folder moves to the Trash when confirmed, though another account's folder for it was turned off later", async () => {
  const moved: string[] = [];
  let now = 0;
  const { h, folder, root } = boundFolder({
    now: () => ++now,
    stateDirFor: async (_brainUrl, at) => (basename(at) === 'theirs' ? `${at}.state` : dirname(at)),
    brainDeleted: () => true,
    moveFolderToTrash: async (question) => {
      moved.push(question.folder);
      return { ok: true };
    },
  });
  const theirs = join(root, 'theirs');
  h.bindings.push({ projectUrl: URL_A, folder: theirs, principalId: PRINCIPAL_B });
  expect(await h.manager.turnOff(URL_A)).toEqual({ ok: true });
  expect(h.bindings).toMatchObject([{ folder: theirs }]);
  await h.manager.retireDeletedBrain(URL_A);
  expect(await h.manager.remove(URL_A, 'request', folder)).toEqual({ ok: true });
  expect(moved).toEqual([folder]);
  expect(h.retired).toMatchObject([
    { folder: theirs, cause: 'turned-off' },
    { folder, cause: 'removed' },
  ]);
});

function deletedBrainFolder(overrides: Partial<FolderBindingManagerDeps> = {}) {
  const moved: string[] = [];
  const bound = boundFolder({
    brainDeleted: () => true,
    moveFolderToTrash: async (question) => {
      moved.push(question.folder);
      return { ok: true };
    },
    ...overrides,
  });
  return { ...bound, moved };
}

async function expectRemovalRefused({ h, folder, moved }: ReturnType<typeof deletedBrainFolder>) {
  expect(await h.manager.remove(URL_A, 'request', folder)).toMatchObject({
    ok: false,
    reason: 'folder-changed',
  });
  expect(moved).toEqual([]);
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
}

test.each([
  { synced: 'that folder', at: (folder: string) => folder },
  { synced: 'a folder inside it', at: (folder: string) => join(folder, 'inner') },
  { synced: 'a folder around it', at: (folder: string) => dirname(folder) },
])(
  "a deleted brain's folder stays in place when another brain syncs $synced now",
  async ({ at }) => {
    const fixture = deletedBrainFolder();
    const { h, folder } = fixture;
    await h.manager.retireDeletedBrain(URL_A);
    mkdirSync(at(folder), { recursive: true });
    h.bindings.push({ projectUrl: URL_SYNCED, folder: at(folder), principalId: PRINCIPAL_A });
    await expectRemovalRefused(fixture);
  },
);

test.runIf(probeCaseInsensitiveTmp())(
  "a deleted brain's folder stays in place when another brain syncs it under a name with different capitals",
  async () => {
    const fixture = deletedBrainFolder();
    const { h, root } = fixture;
    await h.manager.retireDeletedBrain(URL_A);
    h.bindings.push({
      projectUrl: URL_SYNCED,
      folder: join(root, 'NOTES'),
      principalId: PRINCIPAL_A,
    });
    await expectRemovalRefused(fixture);
  },
);

test.runIf(probeCaseInsensitiveTmp())(
  "a deleted brain's folder renamed to different capitals stays in place when another brain syncs an unreadable folder inside it",
  async () => {
    const fixture = deletedBrainFolder();
    const { h, folder, root } = fixture;
    await h.manager.retireDeletedBrain(URL_A);
    renameSync(folder, join(root, 'Notes'));
    const closed = join(folder, 'Private');
    const synced = join(closed, 'Work');
    mkdirSync(synced, { recursive: true });
    chmodSync(closed, 0o000);
    onTestFinished(() => chmodSync(closed, 0o700));
    h.bindings.push({ projectUrl: URL_SYNCED, folder: synced, principalId: PRINCIPAL_A });
    await expectRemovalRefused(fixture);
  },
);

test("a deleted brain's folder stays in place when another OpenKnowledge app syncs it now", async () => {
  const asked: string[] = [];
  const fixture = deletedBrainFolder({
    otherInstallSyncing: (folder) => {
      asked.push(folder);
      return {
        channel: 'beta',
        productLabel: 'OpenKnowledge (Beta)',
        folder,
        projectUrl: URL_SYNCED,
        relation: 'same',
      };
    },
  });
  await fixture.h.manager.retireDeletedBrain(URL_A);
  await expectRemovalRefused(fixture);
  expect(asked).toEqual([fixture.folder]);
});

test('turning off the folders of a deleted brain again changes nothing, and finishes one that stopped halfway', async () => {
  const { h, folder } = boundFolder();
  vi.spyOn(h.deps, 'forgetBinding').mockImplementationOnce(() => {
    throw new Error('disk full');
  });
  await h.manager.retireDeletedBrain(URL_A);
  expect(h.bindings).toMatchObject([{ folder }]);
  const recorded = structuredClone(h.retired);
  expect(recorded).toMatchObject([{ folder, cause: 'turned-off' }]);
  await h.manager.retireDeletedBrain(URL_A);
  expect(h.bindings).toEqual([]);
  expect(h.retired).toEqual(recorded);
  const events = h.events.length;
  await h.manager.retireDeletedBrain(URL_A);
  expect(h.retired).toEqual(recorded);
  expect(h.events).toHaveLength(events);
});

test('a folder removed before its brain was deleted keeps its record', async () => {
  const { h, folder } = boundFolder({ moveFolderToTrash: async () => ({ ok: true }) });
  expect(await h.manager.remove(URL_A, 'request', folder)).toEqual({ ok: true });
  const recorded = structuredClone(h.retired);
  expect(recorded).toMatchObject([{ folder, cause: 'removed' }]);
  await h.manager.retireDeletedBrain(URL_A);
  expect(h.retired).toEqual(recorded);
});

test('a deleted brain whose sync holds unsaved edits is turned off once that process exits, and is not started again', async () => {
  const { h, folder, root } = boundFolder({ stateDirFor: async (_brainUrl, at) => `${at}.state` });
  const theirs = join(root, 'theirs');
  h.bindings.push({ projectUrl: URL_A, folder: theirs, principalId: PRINCIPAL_B });
  await h.manager.resumeForBrain(URL_A);
  const host = hostFor(h, folder);
  controlStopTime();
  const retiring = h.manager.retireDeletedBrain(URL_A);
  await vi.advanceTimersByTimeAsync(0);
  host.send({ type: 'shutdown-pending' });
  await vi.advanceTimersByTimeAsync(1);
  await retiring;
  expect(host.killed).toBe(false);
  expect(h.bindings).toMatchObject([{ folder }]);
  expect(h.retired).toMatchObject([{ folder: theirs }]);
  expect(h.manager.getState(URL_A)?.folder).toBe(folder);
  host.send({ type: 'shutdown-settled' });
  host.exit();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.bindings).toEqual([]);
  expect(h.retired).toMatchObject([{ folder: theirs }, { folder, cause: 'turned-off' }]);
  expect(h.manager.getState(URL_A)).toBeNull();
  expect(h.hosts).toHaveLength(1);
});

test('a sync process killed while its brain is being turned off is waited for before its folder is recorded as off', async () => {
  const host = new LateExitHost();
  const { h, folder } = boundFolder({ forkHost: () => host });
  await h.manager.resumeForBrain(URL_A);
  controlStopTime();
  const retiring = h.manager.retireDeletedBrain(URL_A);
  await vi.advanceTimersByTimeAsync(1);
  expect(host.killed).toBe(true);
  expect(h.retired).toEqual([]);
  host.exit();
  await retiring;
  expect(h.retired).toMatchObject([{ folder, cause: 'turned-off' }]);
  expect(h.bindings).toEqual([]);
});

test('a brain deleted while its folder is still being chosen ends with that folder turned off', async () => {
  const choosing = Promise.withResolvers<void>();
  const picked = Promise.withResolvers<string>();
  const h = makeHarness({
    promptFolder: () => {
      choosing.resolve();
      return picked.promise;
    },
  });
  const binding = h.manager.bind(URL_A, 'Notes');
  await choosing.promise;
  const retiring = h.manager.retireDeletedBrain(URL_A);
  picked.resolve('/chosen/Notes');
  expect(await binding).toEqual({ ok: true, folder: '/chosen/Notes' });
  await retiring;
  expect(h.bindings).toEqual([]);
  expect(h.retired).toMatchObject([{ folder: '/chosen/Notes', cause: 'turned-off' }]);
  expect(h.manager.getState(URL_A)).toBeNull();
});

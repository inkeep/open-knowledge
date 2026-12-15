import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { directoryIdentity, encodeFsIdentity } from '../fs-identity.ts';
import type { FolderBindingManagerDeps, FolderTrashAnswer } from './folder-bindings.ts';
import {
  answerCommand,
  authState,
  FakeHost,
  lastCommand,
  makeHarness,
  PRINCIPAL_A,
  URL_A,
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

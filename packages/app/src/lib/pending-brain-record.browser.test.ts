import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openPage } from '@/test-utils/page-realm.test-helper';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from './cloud-creation-window';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { sweepPersistedResources } from './data/persisted-resources';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import {
  discardPendingBrain,
  failedPendingBrains,
  holdsPendingBrainCopy,
  markPendingBrainFailed,
  markPendingBrainReady,
  markPendingBrainSynced,
  notePendingWriting,
  type PendingBrainIdentity,
  pendingBrainAt,
  pendingBrainRoute,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
  signedInAccountHoldsUnacknowledgedWriting,
  subscribePendingBrains,
} from './pending-brain-record';

type PendingBrainRecordModule = typeof import('./pending-brain-record');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const RECORDS_OF_USR_1A2B = `ok@${ENCODED_SERVER}/a/usr_1a2b:pending-brains-v1`;
const RECORDS_OF_USR_1 = `ok@${ENCODED_SERVER}/a/usr_1:pending-brains-v1`;
const RECORDS_OF_USR_12 = `ok@${ENCODED_SERVER}/a/usr_12:pending-brains-v1`;

const roadmap: PendingBrainIdentity = {
  brainId: 'brain-roadmap',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  alias: 'roadmap',
  name: 'Roadmap',
  description: '',
  createdAt: 1_000,
  audience: 'team',
};
const roadmapStored = { ...roadmap, operationId: roadmap.brainId };
const at = { workspaceAlias: 'acme', alias: 'roadmap' };

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const frame of frames.splice(0)) frame.remove();
  resetPendingBrainsForTests();
  resetPageAccountForTests();
  document.head.querySelector(`meta[name="${LAUNCHER_SHELL_META_NAME}"]`)?.remove();
  localStorage.clear();
});

describe('the stored pending Brain record', () => {
  test('is kept in this browser for its account only, and read back after the module forgets it', () => {
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: 42 },
    ]);
    expect(readPendingBrains('account-b')).toEqual([]);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(true);
    expect(holdsPendingBrainCopy('account-b', roadmap.brainId)).toBe(false);
    expect(pendingBrainAt('account-a', at)).toMatchObject({ brainId: roadmap.brainId });
    expect(pendingBrainAt('account-b', at)).toBeUndefined();
  });

  test('leaves nothing in storage once its writing is synced or it is discarded', () => {
    recordAcceptedBrain('account-a', roadmap);
    markPendingBrainReady('account-a', roadmap.brainId);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(true);
    expect(pendingBrainAt('account-a', at)).toMatchObject({ phase: 'ready' });
    markPendingBrainSynced('account-a', roadmap.brainId, []);
    expect(localStorage.length).toBe(0);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(false);
    recordAcceptedBrain('account-a', roadmap);
    discardPendingBrain('account-a', roadmap.brainId);
    expect(localStorage.length).toBe(0);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(false);
  });

  test('a failed setup keeps the writing to offer back, until it is discarded', () => {
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    markPendingBrainFailed('account-a', roadmap.brainId, 'setup-failed');
    resetPendingBrainsForTests();
    expect(failedPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'failed', wroteAt: 42, failure: 'setup-failed' },
    ]);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(true);
    discardPendingBrain('account-a', roadmap.brainId);
    expect(failedPendingBrains('account-a')).toEqual([]);
  });

  test('stops routing and offers the writing back when the server answers another Brain at its path', () => {
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    expect(
      pendingBrainRoute('account-a', at, {
        kind: 'served',
        brainId: roadmap.brainId,
        ready: false,
      }),
    ).toEqual({
      kind: 'pending',
      record: { ...roadmapStored, phase: 'accepted', wroteAt: 42 },
    });
    const displaced = { ...roadmapStored, phase: 'failed', wroteAt: 42, failure: 'brain-replaced' };
    expect(
      pendingBrainRoute('account-a', at, { kind: 'served', brainId: 'brain-other', ready: true }),
    ).toEqual({
      kind: 'server',
      displaced,
    });
    resetPendingBrainsForTests();
    expect(failedPendingBrains('account-a')).toEqual([displaced]);
  });

  test('tells subscribers about each change it saves, and nothing after they unsubscribe', () => {
    let calls = 0;
    const unsubscribe = subscribePendingBrains(() => {
      calls += 1;
    });
    recordAcceptedBrain('account-a', roadmap);
    markPendingBrainReady('account-a', roadmap.brainId);
    markPendingBrainReady('account-a', roadmap.brainId);
    expect(calls).toBe(2);
    unsubscribe();
    discardPendingBrain('account-a', roadmap.brainId);
    expect(calls).toBe(2);
  });

  test('a stored value it cannot read counts as no records, and the next change replaces it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordAcceptedBrain('account-a', roadmap);
    const key = localStorage.key(0);
    if (key === null) throw new Error('expected a stored record');
    localStorage.setItem(key, '{not json');
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([]);
    localStorage.setItem(key, JSON.stringify([{ brainId: 'only-an-id' }]));
    expect(readPendingBrains('account-a')).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    recordAcceptedBrain('account-a', roadmap);
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);
  });

  test('a stored record it cannot read does not hide the records it can, and a write keeps them', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordAcceptedBrain('account-a', roadmap);
    const key = localStorage.key(0);
    if (key === null) throw new Error('expected a stored record');
    const readable = JSON.parse(localStorage.getItem(key) ?? '[]');
    localStorage.setItem(key, JSON.stringify([{ brainId: 'only-an-id' }, ...readable]));
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);

    notePendingWriting('account-a', roadmap.brainId, 123);

    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: 123 },
    ]);
  });

  test('survives the cache sweep that runs on every cached read, and is cleared when its account signs out', async () => {
    signInAs('usr_1a2b');
    recordAcceptedBrain('usr_1a2b', roadmap);
    sweepPersistedResources();
    expect(readPendingBrains('usr_1a2b')).toHaveLength(1);
    await clearSignedOutAccount({ server: SERVER, accountId: 'usr_1a2b' });
    expect(readPendingBrains('usr_1a2b')).toEqual([]);
  });
});

describe('where the pending Brain record is kept', () => {
  test("is the account's own name in this browser's local storage", () => {
    recordAcceptedBrain('usr_1a2b', roadmap);

    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_1A2B]);
    expect(JSON.parse(localStorage.getItem(RECORDS_OF_USR_1A2B) ?? 'null')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);
  });

  test("is not read for an account whose id another account's id begins with", () => {
    recordAcceptedBrain('usr_12', roadmap);
    notePendingWriting('usr_12', roadmap.brainId, 42);
    signInAs('usr_1');

    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_12]);
    expect(readPendingBrains('usr_1')).toEqual([]);
    expect(holdsPendingBrainCopy('usr_1', roadmap.brainId)).toBe(false);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
  });

  test('is not kept or read on a page that is not a shell page, which has no Cloud account', async () => {
    localStorage.setItem(
      RECORDS_OF_USR_1A2B,
      JSON.stringify([{ ...roadmapStored, phase: 'accepted', wroteAt: 42 }]),
    );
    const localWebPage = await openPage('/notes.md');
    const pending = await localWebPage.load<PendingBrainRecordModule>(
      '/src/lib/pending-brain-record.ts',
    );

    expect(pending.holdsPendingBrainCopy('usr_1a2b', roadmap.brainId)).toBe(false);
    expect(pending.readPendingBrains('usr_1a2b')).toEqual([]);
    pending.recordAcceptedBrain('usr_9z9z', roadmap);
    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_1A2B]);
  });
});

describe('a change another window makes to the pending Brain records', () => {
  test("reaches subscribers when it is the signed-in account's record, following the account as it changes", async () => {
    const written = JSON.stringify([{ ...roadmapStored, phase: 'accepted', wroteAt: null }]);
    signInAs('usr_1');
    let calls = 0;
    const unsubscribe = subscribePendingBrains(() => {
      calls += 1;
    });
    const delivered: string[] = [];
    const witness = (event: StorageEvent) => {
      if (event.key !== null) delivered.push(event.key);
    };
    window.addEventListener('storage', witness);
    const other = anotherWindow();

    other.localStorage.setItem(RECORDS_OF_USR_12, written);
    other.localStorage.setItem(RECORDS_OF_USR_1, written);
    await vi.waitFor(() => expect(delivered).toEqual([RECORDS_OF_USR_12, RECORDS_OF_USR_1]));
    expect(calls).toBe(1);

    signInAs('usr_12');
    other.localStorage.removeItem(RECORDS_OF_USR_12);
    await vi.waitFor(() => expect(calls).toBe(2));

    other.localStorage.removeItem(RECORDS_OF_USR_1);
    other.localStorage.setItem(RECORDS_OF_USR_12, written);
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    expect(calls).toBe(3);

    unsubscribe();
    other.localStorage.removeItem(RECORDS_OF_USR_12);
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    window.removeEventListener('storage', witness);
    expect(calls).toBe(3);
  });
});

describe('whether the signed-in account holds writing the server has not acknowledged', () => {
  test('is true from the first writing in a Brain being set up until that writing is synced', () => {
    signInAs('account-a');
    recordAcceptedBrain('account-a', roadmap);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
    notePendingWriting('account-a', roadmap.brainId);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
    markPendingBrainReady('account-a', roadmap.brainId);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
    markPendingBrainSynced('account-a', roadmap.brainId, []);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
  });

  test('stops once the server serves the Brain ready and its writing is then synced, even when its creation status can no longer be read', () => {
    signInAs('account-a');
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId);
    expect(
      pendingBrainRoute('account-a', at, { kind: 'served', brainId: roadmap.brainId, ready: true }),
    ).toEqual({
      kind: 'pending',
      record: expect.objectContaining({ phase: 'ready' }),
    });
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
    markPendingBrainSynced('account-a', roadmap.brainId, []);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
  });

  test('stays armed when the server gives no answer long after acceptance', () => {
    signInAs('account-a');
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    expect(
      pendingBrainRoute(
        'account-a',
        at,
        { kind: 'unknown' },
        roadmap.createdAt + 100 * CLOUD_CREATION_SETTLES_WITHIN_MS,
      ),
    ).toEqual({ kind: 'pending', record: { ...roadmapStored, phase: 'accepted', wroteAt: 42 } });
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: 42 },
    ]);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
  });

  test('stops once the server still has no such Brain after the creation window, and offers the writing back', () => {
    signInAs('account-a');
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    expect(
      pendingBrainRoute(
        'account-a',
        at,
        { kind: 'absent' },
        roadmap.createdAt + CLOUD_CREATION_SETTLES_WITHIN_MS,
      ),
    ).toMatchObject({ kind: 'pending' });
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
    expect(
      pendingBrainRoute(
        'account-a',
        at,
        { kind: 'absent' },
        roadmap.createdAt + CLOUD_CREATION_SETTLES_WITHIN_MS + 1,
      ),
    ).toEqual({
      kind: 'failed',
      record: { ...roadmapStored, phase: 'failed', wroteAt: 42, failure: 'setup-failed' },
    });
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
    expect(failedPendingBrains('account-a')).toHaveLength(1);
  });

  test("is false for another account's writing and once the setup failed", () => {
    signInAs('account-b');
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
    signInAs('account-a');
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
    markPendingBrainFailed('account-a', roadmap.brainId, 'setup-failed');
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
  });
});

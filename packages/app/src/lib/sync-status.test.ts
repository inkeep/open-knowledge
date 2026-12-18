import { describe, expect, test } from 'vitest';
import {
  initialSyncStatus,
  SAVE_STUCK_AFTER_MS,
  SAVING_SLOW_AFTER_MS,
  type ShownSyncStatus,
  SYNC_SUCCESS_SHOWN_MS,
  type SyncDotModel,
  type SyncDotStatus,
  type SyncFacts,
  stepSyncStatus,
  syncAlerts,
  syncStatusTone,
  syncStatusWakeAt,
} from './sync-status';

const HEALTHY: SyncFacts = {
  brain: 'cloud',
  connection: 'synced',
  pending: [],
  unreadable: [],
  creating: [],
  created: [],
  settingUp: false,
  setupFailed: false,
  movingToCloud: false,
  keptPages: [],
  recoveryFailed: false,
  problems: [],
  account: null,
  accessPaused: false,
};

const START = 1_000_000;

const STUCK_ROADMAP: ShownSyncStatus = { kind: 'stuck', pages: ['roadmap'], unreadable: false };

function rig(initial: Partial<SyncFacts> = {}) {
  let now = START;
  let facts: SyncFacts = { ...HEALTHY, ...initial };
  let model: SyncDotModel = initialSyncStatus(facts, now);
  return {
    get status(): SyncDotStatus {
      return model.status;
    },
    get issues(): readonly ShownSyncStatus[] {
      return model.issues;
    },
    get wakeAt() {
      return syncStatusWakeAt(model);
    },
    set(next: Partial<SyncFacts>) {
      facts = { ...facts, ...next };
      model = stepSyncStatus(model, { kind: 'facts', facts }, now);
    },
    commit(documentPath: string) {
      model = stepSyncStatus(model, { kind: 'committed', documentPath }, now);
    },
    discard(documentPath: string) {
      model = stepSyncStatus(model, { kind: 'discarded', documentPath }, now);
    },
    rename(from: string, to: string) {
      model = stepSyncStatus(model, { kind: 'renamed', from, to }, now);
    },
    advance(ms: number) {
      now += ms;
      model = stepSyncStatus(model, { kind: 'tick' }, now);
    },
    elapse(ms: number) {
      now += ms;
    },
  };
}

describe('hidden states', () => {
  test('nothing shows while every edit is confirmed', () => {
    expect(rig().status).toEqual({ kind: 'hidden' });
  });

  test('saving that the database confirms within 3 s never shows', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVING_SLOW_AFTER_MS - 1);
    dot.set({ pending: [] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('typing that keeps the page pending stays hidden while each edit is confirmed', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    for (let second = 0; second < 10; second += 1) {
      dot.advance(1_000);
      dot.commit('roadmap');
    }
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a connection still reconnecting with nothing waiting shows nothing', () => {
    const dot = rig();
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('being signed out or signed in as someone else is not a dot state', () => {
    const signedOut = rig({ account: 'signed-out' });
    expect(signedOut.status).toEqual({ kind: 'hidden' });
    const otherAccount = rig({ account: 'other-account', pending: ['roadmap'] });
    otherAccount.advance(SAVING_SLOW_AFTER_MS);
    expect(otherAccount.status).toEqual({ kind: 'saving-slow' });
  });

  test('a cloud brain still connecting shows nothing until its answer is overdue', () => {
    const dot = rig({ connection: 'connecting' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'slow' });
    expect(dot.status).toEqual({ kind: 'connecting' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });
});

describe('gray states', () => {
  test('saving slowly shows after 3 s unconfirmed while connected, then clears without green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    expect(dot.wakeAt).not.toBeNull();
    dot.advance(SAVING_SLOW_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the grace runs from the newest confirmation for that page, not from its first edit', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(2_000);
    dot.commit('roadmap');
    dot.advance(2_000);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1_000);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
  });

  test('a confirmation for one page does not hide another page that is still unconfirmed', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(2_000);
    dot.commit('launch');
    dot.advance(1_000);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
  });

  test('reconnecting with edits waiting lists the pages; reconnecting clears it with no green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: ['roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the saving grace restarts on reconnect, so a long outage does not read as stuck', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'], connection: 'reconnecting' });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
  });

  test('offline shows at once with every edit saved, and lists an edit made while offline', () => {
    const dot = rig();
    dot.set({ connection: 'offline' });
    expect(dot.status).toEqual({ kind: 'offline', pages: [], creating: [], lastSyncedAt: START });
    dot.set({ pending: ['launch', 'roadmap'] });
    expect(dot.status).toEqual({
      kind: 'offline',
      pages: ['launch', 'roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
  });

  test('coming back online with nothing waiting clears offline with no green', () => {
    const dot = rig();
    dot.set({ connection: 'offline' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a new brain shows setting up at once and suspends the saving grace', () => {
    const dot = rig({ settingUp: true, pending: ['untitled'] });
    expect(dot.status).toEqual({ kind: 'setting-up' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'setting-up' });
  });

  test('a local brain server unreachable shows restarting, whatever is pending', () => {
    const dot = rig({ brain: 'local' });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'restarting' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a brain moving to the cloud shows that while its server is away, instead of restarting or stopped', () => {
    const dot = rig({ brain: 'local', movingToCloud: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'moving-to-cloud' });
    expect(syncStatusTone(dot.status.kind)).toBe('gray');
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'moving-to-cloud' });
    dot.set({ problems: [{ kind: 'update-required' }] });
    expect(dot.status).toEqual({ kind: 'update-required' });
    dot.set({ problems: [], movingToCloud: false });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
  });

  test('a cloud brain never reports restarting or a stopped server', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status.kind).toBe('reconnecting');
    dot.set({ connection: 'offline' });
    expect(dot.status.kind).toBe('offline');
  });
});

describe('a new page whose create is still out', () => {
  const REFUSED = {
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: null,
    keptIn: 'window',
    attempt: 'retrying',
  } as const;
  const UNTITLED = { documentPath: 'untitled', holdId: 'first-hold' };
  const UNTITLED_2 = { documentPath: 'untitled-2', holdId: 'second-hold' };
  const MOVED = { documentPath: 'untitled-2', holdId: UNTITLED.holdId };

  test('offline, it is listed as not created rather than as saved on this device', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    expect(dot.status).toEqual({
      kind: 'offline',
      pages: [],
      creating: ['untitled'],
      lastSyncedAt: null,
    });
  });

  test('reconnecting, it keeps the dot showing even with no other edit waiting', () => {
    const dot = rig();
    dot.set({ connection: 'reconnecting', creating: [UNTITLED] });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: [],
      creating: ['untitled'],
      lastSyncedAt: START,
    });
  });

  test('connected, it shows once its create has been out for 3 s and never becomes the stuck card', () => {
    const dot = rig();
    dot.set({ creating: [UNTITLED] });
    expect(dot.wakeAt).toBe(START + SAVING_SLOW_AFTER_MS);
    dot.advance(SAVING_SLOW_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'creating', documentPaths: ['untitled'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.issues).toEqual([{ kind: 'creating', documentPaths: ['untitled'] }]);
  });

  test('offline with only a new page, then back online and created, it ends saying back online', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ creating: [], created: [UNTITLED] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a new page created once back online whose text is still saving counts once', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    dot.set({ creating: [], created: [UNTITLED], pending: ['untitled'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline with only a new page that is refused and then discarded, it ends with nothing saved', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced', problems: [{ ...REFUSED, attempt: 'refused' }] });
    dot.set({ creating: [], problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('offline, a new page under the name of a page created earlier, refused and then discarded, ends with nothing saved', () => {
    const reused = { documentPath: 'untitled', holdId: 'later-hold' };
    const dot = rig({ connection: 'offline', creating: [reused], created: [UNTITLED] });
    dot.set({ connection: 'synced', problems: [{ ...REFUSED, attempt: 'refused' }] });
    dot.set({ creating: [], problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('offline, a new page that moves to a free name before it is created counts once', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    dot.set({ creating: [MOVED] });
    dot.set({ creating: [], created: [MOVED] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a new page that moves and is created between two reads still counts once', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    dot.set({ creating: [], created: [MOVED] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test("offline, a new page with a Couldn't create card still counts as waiting", () => {
    const dot = rig({
      connection: 'offline',
      creating: [UNTITLED],
      problems: [{ ...REFUSED, attempt: 'refused' }],
    });
    expect(dot.issues).toEqual([
      { ...REFUSED, attempt: 'refused' },
      { kind: 'offline', pages: [], creating: ['untitled'], lastSyncedAt: null },
    ]);
  });

  test("connected, the gray creating listing leaves out a page its Couldn't create card already shows", () => {
    const dot = rig({ creating: [UNTITLED, UNTITLED_2], problems: [REFUSED] });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.issues).toEqual([REFUSED, { kind: 'creating', documentPaths: ['untitled-2'] }]);
  });

  test("a page whose Couldn't create card clears while it is still listed waits 3 s before it shows as creating", () => {
    const dot = rig({ creating: [UNTITLED], problems: [REFUSED] });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.issues).toEqual([REFUSED]);
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    expect(dot.wakeAt).toBe(START + 2 * SAVING_SLOW_AFTER_MS);
    dot.set({ creating: [], created: [UNTITLED] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a refusal cleared while its page is still being created shows no success until the page exists', () => {
    const dot = rig({ problems: [REFUSED] });
    dot.set({ problems: [], creating: [UNTITLED_2] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ creating: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });
});

describe('last synced time', () => {
  function lastSyncedAt(status: SyncDotStatus): number | null | undefined {
    return status.kind === 'offline' || status.kind === 'reconnecting'
      ? status.lastSyncedAt
      : undefined;
  }

  test('offline says when the connection last left synced, with or without edits waiting', () => {
    const dot = rig();
    dot.advance(5_000);
    dot.set({ connection: 'offline' });
    expect(lastSyncedAt(dot.status)).toBe(START + 5_000);
    dot.advance(60_000);
    dot.set({ pending: ['roadmap'] });
    expect(dot.status.kind).toBe('offline');
    expect(lastSyncedAt(dot.status)).toBe(START + 5_000);
  });

  test('after edits went unsaved, the time is when the oldest of them was made, not the drop', () => {
    const dot = rig();
    dot.advance(1_000);
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS + 240_000);
    expect(dot.status.kind).toBe('stuck');
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('edits unsaved past the threshold date the last sync even when no wake ran before the drop', () => {
    const dot = rig();
    dot.advance(1_000);
    dot.set({ pending: ['roadmap'] });
    dot.elapse(SAVE_STUCK_AFTER_MS + 10_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('an edit still unconfirmed under the threshold leaves the drop time as the last sync', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(500);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 500);
  });

  test('the time holds through a stretch of reconnecting and offline', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(1_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
    dot.advance(30_000);
    dot.set({ connection: 'offline' });
    expect(dot.status.kind).toBe('offline');
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
    dot.advance(30_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('an overdue answer ends the synced stretch, so a drop after it keeps the earlier time', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(1_000);
    dot.set({ connection: 'slow' });
    dot.advance(10_000);
    dot.set({ connection: 'offline' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('syncing again replaces the time with the next moment the connection drops', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.set({ connection: 'offline' });
    dot.advance(10_000);
    dot.set({ connection: 'synced' });
    dot.advance(20_000);
    dot.set({ connection: 'reconnecting' });
    expect(dot.status.kind).toBe('reconnecting');
    expect(lastSyncedAt(dot.status)).toBe(START + 30_000);
  });

  test('no time is known when the app started without a connection', () => {
    const offline = rig({ connection: 'offline', pending: ['roadmap'] });
    expect(offline.status.kind).toBe('offline');
    expect(lastSyncedAt(offline.status)).toBeNull();
    const connecting = rig({ connection: 'connecting', pending: ['roadmap'] });
    connecting.advance(1_000);
    connecting.set({ connection: 'reconnecting' });
    expect(connecting.status.kind).toBe('reconnecting');
    expect(lastSyncedAt(connecting.status)).toBeNull();
  });
});

describe('green states', () => {
  test('back online after offline with edits waiting: gray until every edit is confirmed, then green for 3 s', () => {
    const dot = rig();
    dot.set({ connection: 'offline' });
    dot.set({ pending: ['launch', 'roadmap'] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
    expect(syncStatusTone(dot.status.kind)).toBe('green');
    dot.advance(SYNC_SUCCESS_SHOWN_MS - 1);
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online counts every page that waited, through a reconnecting stretch', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.set({ connection: 'reconnecting', pending: ['roadmap', 'launch'] });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: ['roadmap', 'launch'],
      creating: [],
      lastSyncedAt: START,
    });
    dot.set({ connection: 'synced', pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
  });

  test('no green while still offline, even once nothing is waiting', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'offline', pages: [], creating: [], lastSyncedAt: START });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online after the only page waiting offline was discarded ends with nothing saved', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.discard('roadmap');
    dot.set({ pending: [] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online after the only page waiting offline was discarded ends with nothing saved when the reconnect arrives before the next read', () => {
    const sampled = ['roadmap'];
    const dot = rig();
    dot.set({ connection: 'offline', pending: sampled });
    dot.discard('roadmap');
    dot.set({ connection: 'synced', pending: sampled });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online still counts a page that saved after reconnecting when a later edit to it is discarded', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap', 'launch'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: ['launch'] });
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.discard('roadmap');
    dot.set({ pending: ['launch'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
  });

  test('back online counts a page that waited offline and saved, but not one discarded while offline', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap', 'launch'] });
    dot.discard('launch');
    dot.set({ pending: ['roadmap'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online counts a new page saved under the name of one discarded while offline', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.discard('roadmap');
    dot.set({ pending: [] });
    dot.set({ pending: ['roadmap'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online after a page renamed and then discarded while offline ends with nothing saved', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.discard('plan');
    dot.set({ pending: [] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online counts a page renamed while offline once when it saves', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('brain ready once setup finishes and its pages are confirmed', () => {
    const dot = rig({ settingUp: true, pending: ['untitled'] });
    dot.set({ settingUp: false });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'brain-ready' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a setup that failed never says the brain is ready', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false, setupFailed: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a page refused during setup shows red instead of brain ready, and a retry ends in green', () => {
    const dot = rig({ settingUp: true });
    dot.set({
      settingUp: false,
      problems: [
        {
          kind: 'create-failed',
          documentPath: 'Untitled 3',
          detail: null,
          keptIn: 'device',
          attempt: 'refused',
        },
      ],
    });
    expect(dot.status).toEqual({
      kind: 'create-failed',
      documentPath: 'Untitled 3',
      detail: null,
      keptIn: 'device',
      attempt: 'refused',
    });
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a green is replaced at once by a state that needs showing', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false });
    expect(dot.status).toEqual({ kind: 'brain-ready' });
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    expect(dot.status).toEqual({
      kind: 'offline',
      pages: ['roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
  });
});

describe('red states', () => {
  test('edits unconfirmed for 60 s while connected turn red, and a confirmation ends in green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(1);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('discarding one waiting page preserves confirmation when another finishes saving', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(1);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.discard('launch');
    dot.set({ pending: ['roadmap'] });
    dot.commit('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a new draft under the name of a discarded red page ends in green when it saves', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.discard('roadmap');
    dot.set({ pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.commit('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a page that finished saving before the other waiting page is discarded still ends in green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(1);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.set({ pending: ['launch'] });
    dot.discard('launch');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a page that saved while another stayed red, which is then discarded, still ends in green', () => {
    const dot = rig({ pending: ['roadmap', 'launch'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.set({ pending: ['launch'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch'], unreadable: false });
    dot.discard('launch');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a page that saved while another stayed red still ends in green after a save refusal led for a while and the other page is discarded', () => {
    const dot = rig({ pending: ['roadmap', 'launch'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.set({ pending: ['launch'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch'], unreadable: false });
    dot.set({ problems: [{ kind: 'save-refused', documentPaths: ['notes'] }] });
    expect(dot.status).toEqual({ kind: 'save-refused', documentPaths: ['notes'] });
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch'], unreadable: false });
    dot.discard('launch');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a red page renamed and then discarded ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['plan'], unreadable: false });
    dot.discard('plan');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a red page renamed and then saved ends in green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a red page confirmed, renamed and then discarded ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.commit('roadmap');
    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.discard('plan');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a waiting page confirmed and then discarded before the next read ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.commit('roadmap');
    dot.discard('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the last waiting page confirmed and then discarded after another was discarded ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(1);
    expect(dot.status.kind).toBe('stuck');

    dot.discard('launch');
    dot.set({ pending: ['roadmap'] });
    dot.commit('roadmap');
    dot.discard('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('red edits name every page still waiting, the longest wait first, and a confirmation moves its page to the back', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(10_000);
    dot.set({ pending: ['launch', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 10_000);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['roadmap', 'launch'], unreadable: false });
    dot.commit('roadmap');
    expect(dot.status.kind).not.toBe('stuck');
    dot.advance(10_000);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: false });
  });

  test('red edits say another window holds them only when every page waiting is one this window cannot read', () => {
    const dot = rig();
    dot.set({ pending: ['launch', 'roadmap'], unreadable: ['launch', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: true });
    dot.set({ unreadable: ['launch'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: false });
  });

  test('a local brain server down for 20 s is stopped, and coming back with edits saved is green', () => {
    const dot = rig({ brain: 'local', pending: ['onboarding'] });
    dot.set({ connection: 'offline' });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test.each([
    { kind: 'save-refused', documentPaths: ['pricing'] },
    { kind: 'no-edit-access', documentPaths: ['pricing'] },
  ] as const)(
    'signing back in while $kind shows, then dealing with its recovery copy, ends with no green',
    (problem) => {
      const dot = rig({ account: 'signed-out', problems: [problem] });
      dot.set({ account: null });
      expect(dot.status).toEqual(problem);
      dot.set({ problems: [] });
      expect(dot.status).toEqual({ kind: 'hidden' });
      dot.advance(SYNC_SUCCESS_SHOWN_MS);
      expect(dot.status).toEqual({ kind: 'hidden' });
    },
  );

  test('while signed out, unsaved edits stay gray rather than turning red with advice to try again', () => {
    const dot = rig({ account: 'signed-out', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    expect(syncAlerts(dot.issues, 'signed-out')).toEqual([
      { account: 'signed-out', dismissible: false },
    ]);
  });

  test('signing back in restarts the saving grace, so edits kept while signed out do not turn red at once', () => {
    const dot = rig({ account: 'other-account', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    dot.set({ account: null });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(1);
    expect(dot.status).toEqual(STUCK_ROADMAP);
  });

  test('signing back in and saving the kept edits ends in green', () => {
    const dot = rig({ account: 'signed-out', pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ account: null });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('storage full stays red until a retry succeeds', () => {
    const dot = rig({ problems: [{ kind: 'storage-full', documentPath: 'roadmap' }] });
    dot.advance(SAVE_STUCK_AFTER_MS * 5);
    expect(dot.status).toEqual({ kind: 'storage-full', documentPath: 'roadmap' });
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('an update requirement outranks every other problem and ends without green', () => {
    const dot = rig({
      problems: [{ kind: 'storage-full', documentPath: null }, { kind: 'update-required' }],
      connection: 'offline',
      pending: ['roadmap'],
    });
    expect(dot.status).toEqual({ kind: 'update-required' });
    dot.set({ problems: [], connection: 'synced', pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('edits refused for lack of edit access stay red until the recovered copies are dealt with, with no green', () => {
    const dot = rig({
      problems: [
        { kind: 'storage-full', documentPath: null },
        { kind: 'no-edit-access', documentPaths: ['roadmap', 'launch'] },
      ],
    });
    expect(dot.status).toEqual({ kind: 'no-edit-access', documentPaths: ['roadmap', 'launch'] });
    dot.set({ problems: [{ kind: 'no-edit-access', documentPaths: ['launch'] }] });
    expect(dot.status).toEqual({ kind: 'no-edit-access', documentPaths: ['launch'] });
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a page the database refused stays red until its recovered copy is opened or dismissed, with no green', () => {
    const dot = rig({
      problems: [
        {
          kind: 'create-failed',
          documentPath: 'Untitled 3',
          detail: null,
          keptIn: 'device',
          attempt: 'refused',
        },
        { kind: 'save-refused', documentPaths: ['pricing'] },
      ],
    });
    expect(dot.status).toEqual({ kind: 'save-refused', documentPaths: ['pricing'] });
    expect(syncStatusTone(dot.status.kind)).toBe('red');
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('edits kept for another reason show only when no other red state does, ahead of edits no copy could be kept of, and end without green', () => {
    const dot = rig({ brain: 'local', keptPages: ['plan'], recoveryFailed: true });
    expect(dot.status).toEqual({ kind: 'edits-kept', documentPaths: ['plan'] });
    expect(syncStatusTone(dot.status.kind)).toBe('red');
    dot.set({
      problems: [
        {
          kind: 'create-failed',
          documentPath: 'Untitled 3',
          detail: null,
          keptIn: 'device',
          attempt: 'refused',
        },
      ],
    });
    expect(dot.status).toEqual({
      kind: 'create-failed',
      documentPath: 'Untitled 3',
      detail: null,
      keptIn: 'device',
      attempt: 'refused',
    });
    dot.set({ problems: [], connection: 'offline' });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
    dot.set({ connection: 'synced', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'edits-kept', documentPaths: ['plan'] });
    dot.set({ keptPages: [] });
    expect(dot.status).toEqual({ kind: 'recovery-failed' });
    dot.set({ recoveryFailed: false });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a failed save on this device outranks every problem but an update', () => {
    const dot = rig({
      problems: [{ kind: 'no-edit-access', documentPaths: ['a'] }, { kind: 'device-save-failed' }],
    });
    expect(dot.status).toEqual({ kind: 'device-save-failed' });
    dot.set({
      problems: [{ kind: 'device-save-failed' }, { kind: 'update-required' }],
    });
    expect(dot.status).toEqual({ kind: 'update-required' });
  });

  test('unsent edits that could not be kept show only when no other red state does, and end without green', () => {
    const dot = rig({ brain: 'local', recoveryFailed: true });
    expect(dot.status).toEqual({ kind: 'recovery-failed' });
    expect(syncStatusTone(dot.status.kind)).toBe('red');
    dot.set({
      problems: [
        {
          kind: 'create-failed',
          documentPath: 'Untitled 3',
          detail: null,
          keptIn: 'device',
          attempt: 'refused',
        },
      ],
    });
    expect(dot.status).toEqual({
      kind: 'create-failed',
      documentPath: 'Untitled 3',
      detail: null,
      keptIn: 'device',
      attempt: 'refused',
    });
    dot.set({ problems: [], connection: 'offline' });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
    dot.set({ connection: 'synced', pending: ['roadmap'] });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'recovery-failed' });
    dot.set({ pending: [] });
    dot.set({ recoveryFailed: false });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('every active state is listed, red ones by urgency and gray ones after, and the dot shows the first', () => {
    const dot = rig({
      problems: [{ kind: 'save-refused', documentPaths: ['pricing'] }, { kind: 'update-required' }],
      keptPages: ['plan'],
      recoveryFailed: true,
      connection: 'offline',
    });
    expect(dot.issues).toEqual([
      { kind: 'update-required' },
      { kind: 'save-refused', documentPaths: ['pricing'] },
      { kind: 'edits-kept', documentPaths: ['plan'] },
      { kind: 'recovery-failed' },
      { kind: 'offline', pages: [], creating: [], lastSyncedAt: null },
    ]);
    expect(dot.status).toEqual(dot.issues[0]);
  });

  test('a stopped local server is listed ahead of kept edits and after every problem', () => {
    const dot = rig({
      brain: 'local',
      keptPages: ['plan'],
      problems: [
        {
          kind: 'create-failed',
          documentPath: 'Untitled 3',
          detail: null,
          keptIn: 'device',
          attempt: 'refused',
        },
      ],
    });
    dot.set({ connection: 'offline' });
    expect(dot.issues.map((issue) => issue.kind)).toEqual([
      'create-failed',
      'server-stopped',
      'edits-kept',
    ]);
  });

  test('a green shows alone, and nothing is listed while every edit is saved', () => {
    const dot = rig({ problems: [{ kind: 'storage-full', documentPath: null }] });
    dot.set({ problems: [] });
    expect(dot.issues).toEqual([{ kind: 'fixed' }]);
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.issues).toEqual([]);
  });

  test('each problem has a red tone and each grace state a gray one', () => {
    expect(syncStatusTone('no-edit-access')).toBe('red');
    expect(syncStatusTone('restarting')).toBe('gray');
    expect(syncStatusTone('offline')).toBe('gray');
    expect(syncStatusTone('hidden')).toBe('none');
  });
});

describe('toasts', () => {
  test.each([
    { status: { kind: 'update-required' }, dismissible: false },
    { status: { kind: 'server-stopped' }, dismissible: false },
    { status: { kind: 'recovery-failed' }, dismissible: true },
    { status: { kind: 'stuck', pages: ['roadmap'], unreadable: false }, dismissible: true },
    { status: { kind: 'save-refused', documentPaths: ['pricing'] }, dismissible: true },
    {
      status: {
        kind: 'create-failed',
        documentPath: 'Untitled 3',
        detail: null,
        keptIn: 'device',
        attempt: 'refused',
      },
      dismissible: true,
    },
    { status: { kind: 'no-edit-access', documentPaths: ['roadmap'] }, dismissible: true },
  ] as const)('a red $status.kind dot also toasts', ({ status, dismissible }) => {
    expect(syncAlerts([status], null)).toEqual([{ status, dismissible }]);
  });

  test('a full brain keeps its red dot with no toast', () => {
    expect(syncAlerts([{ kind: 'storage-full', documentPath: null }], null)).toEqual([]);
  });

  test('edits not saved on this device keep the toast their save shows, so the dot adds none', () => {
    expect(syncAlerts([{ kind: 'device-save-failed' }], null)).toEqual([]);
  });

  test.each([{ status: { kind: 'edits-kept', documentPaths: ['plan'] } }] as const)(
    'a red $status.kind dot also toasts, and the toast can be closed',
    ({ status }) => {
      expect(syncAlerts([status], null)).toEqual([{ status, dismissible: true }]);
    },
  );

  test.each([
    { kind: 'hidden' },
    { kind: 'saving-slow' },
    { kind: 'moving-to-cloud' },
    { kind: 'offline', pages: ['roadmap'], creating: [], lastSyncedAt: null },
    { kind: 'fixed' },
  ] as const)('a dot showing $kind never toasts', (status) => {
    expect(syncAlerts([status], null)).toEqual([]);
  });

  test('signed out and signed in as someone else toast beside whatever the dot shows, and stay until resolved', () => {
    expect(syncAlerts([], 'signed-out')).toEqual([{ account: 'signed-out', dismissible: false }]);
    expect(syncAlerts([STUCK_ROADMAP], 'other-account')).toEqual([
      { status: STUCK_ROADMAP, dismissible: true },
      { account: 'other-account', dismissible: false },
    ]);
  });
});

describe('an overdue answer', () => {
  test('edits unconfirmed for 60 s turn red even while a page or listing answer is overdue', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'], connection: 'slow' });
    expect(dot.status).toEqual({ kind: 'connecting' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
  });
});

describe('wake times', () => {
  test('wakes at the saving grace, then at the stuck threshold, then not at all', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    const start = dot.wakeAt;
    expect(start).not.toBeNull();
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.wakeAt).toBe((start ?? 0) - SAVING_SLOW_AFTER_MS + SAVE_STUCK_AFTER_MS);
    dot.set({ pending: [] });
    expect(dot.wakeAt).toBeNull();
  });

  test('a model nobody ticked past a deadline asks to wake at once', () => {
    const start = 1_000;
    const model = stepSyncStatus(
      initialSyncStatus(HEALTHY, start),
      { kind: 'facts', facts: { ...HEALTHY, pending: ['roadmap'] } },
      start,
    );
    const later = start + SAVE_STUCK_AFTER_MS * 2;
    const wakeAt = syncStatusWakeAt(model);
    expect(wakeAt).not.toBeNull();
    expect(wakeAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(later);
    expect(stepSyncStatus(model, { kind: 'tick' }, later).status).toEqual({
      kind: 'stuck',
      pages: ['roadmap'],
      unreadable: false,
    });
  });

  test('wakes when a green should fade', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false });
    expect(dot.wakeAt).not.toBeNull();
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.wakeAt).toBeNull();
  });
});

describe('sync paused because access could not be checked', () => {
  test('shows gray at once, even with nothing waiting, and raises no toast', () => {
    const dot = rig({ accessPaused: true });
    expect(dot.status).toEqual({ kind: 'access-paused', pages: [] });
    expect(syncStatusTone('access-paused')).toBe('gray');
    expect(syncAlerts(dot.issues, null)).toEqual([]);
  });

  test('turns into a red unsaved warning once an edit has waited past the stuck limit', () => {
    const dot = rig({ accessPaused: true });
    dot.set({ pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'access-paused', pages: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
    expect(syncStatusTone('access-paused-unsaved')).toBe('red');
  });

  test('replaces the ordinary stuck warning, whose retry cannot release the pause', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ accessPaused: true });
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
  });

  test('raises the unsaved warning even when the brain never connected', () => {
    const dot = rig({ accessPaused: true, connection: 'connecting' });
    dot.set({ pending: ['roadmap'] });
    expect(dot.wakeAt).toBe(START + SAVE_STUCK_AFTER_MS);
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
  });

  test('does not warn about an edit discarded before its page leaves the waiting list', () => {
    const dot = rig({ accessPaused: true });
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.discard('roadmap');
    dot.advance(1);
    expect(dot.status).toMatchObject({ kind: 'access-paused' });
  });

  test('confirms with All edits saved once the edits it warned about are saved', () => {
    const dot = rig({ accessPaused: true });
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
    dot.set({ accessPaused: false });
    dot.commit('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('clears when the check answers', () => {
    const dot = rig({ accessPaused: true });
    dot.set({ accessPaused: false });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('leaves a signed-out account to its own notice', () => {
    expect(rig({ accessPaused: true, account: 'signed-out' }).status).not.toMatchObject({
      kind: 'access-paused',
    });
  });
});

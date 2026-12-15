import type {
  BackgroundHostStatus,
  CloudFolderActivityKind,
  CloudFolderActivityRow,
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { ControlError } from '@inkeep/openknowledge-core/server';
import {
  createRemoteFolderBindingManager,
  type SyncedLocation,
} from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, describe, expect, test } from 'vitest';
import { createSyncedFolderCondition } from './synced-folder-condition.ts';
import { createSyncedItemResolver } from './synced-item-resolver.ts';
import type { CloudWindowSpec } from './types.ts';

const BRAIN_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
const BRAIN_B = 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222';
const EDITOR_WINDOW = 7;
const NOTE_WINDOW = 8;
const OTHER_BRAIN_WINDOW = 9;
const LOCAL_WINDOW = 10;

function spec(brainUrl: string): CloudWindowSpec {
  return {
    origin: 'https://cloud.example',
    projectId: brainUrl.split('/').at(-1) ?? '',
    projectUrl: brainUrl,
    issuer: 'https://cloud.example',
    projectName: 'Team notes',
  };
}

function folderState(brainUrl: string, overrides: Partial<CloudFolderState> = {}) {
  return {
    projectUrl: brainUrl,
    folder: '/Users/someone/Knowledge',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    ...overrides,
  } as CloudFolderState;
}

function relayedFolderStates(initial: ReadonlyMap<string, CloudFolderState | null>) {
  const states = new Map(initial);
  const listeners = new Set<(event: CloudFolderStateEvent) => void>();
  return {
    getState: (brainUrl: string) => states.get(brainUrl) ?? null,
    onState(listener: (event: CloudFolderStateEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(brainUrl: string, state: CloudFolderState | null) {
      states.set(brainUrl, state);
      for (const listener of listeners) listener({ projectUrl: brainUrl, state });
    },
    listenerCount: () => listeners.size,
  };
}

function hostAt(initial: BackgroundHostStatus) {
  let status = initial;
  const listeners = new Set<(status: BackgroundHostStatus) => void>();
  return {
    status: () => status,
    onStatus(listener: (status: BackgroundHostStatus) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: BackgroundHostStatus) {
      status = next;
      for (const listener of listeners) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function rig(
  options: {
    readonly states?: ReadonlyMap<string, CloudFolderState | null>;
    readonly host?: ReturnType<typeof hostAt> | null;
    readonly query?: () => Promise<SyncedLocation>;
  } = {},
) {
  const windows = new Map<number, CloudWindowSpec>([
    [EDITOR_WINDOW, spec(BRAIN_A)],
    [NOTE_WINDOW, spec(BRAIN_A)],
    [OTHER_BRAIN_WINDOW, spec(BRAIN_B)],
  ]);
  const runtime = {
    cloudWindowSpec: (id: number | undefined) =>
      id === undefined ? null : (windows.get(id) ?? null),
    currentPrincipal: () => 'principal-a',
  };
  const folderBindings = relayedFolderStates(
    options.states ?? new Map([[BRAIN_A, folderState(BRAIN_A)]]),
  );
  const host = options.host === undefined ? hostAt('running') : options.host;
  const resolver = createSyncedItemResolver({
    windows: runtime,
    folderBindings: {
      syncedLocation:
        options.query ??
        (async () => ({
          kind: 'synced',
          folder: '/Users/someone/Knowledge',
          relPath: '',
          entry: 'folder',
        })),
    },
    backgroundHost: host,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const condition = createSyncedFolderCondition({
    windows: runtime,
    folderBindings,
    agent: resolver,
  });
  disposers.push(
    () => condition.dispose(),
    () => resolver.dispose(),
  );
  const seen: boolean[] = [];
  disposers.push(
    condition.onChange(() => {
      seen.push(condition.holdsFor(EDITOR_WINDOW));
    }),
  );
  return { condition, resolver, folderBindings, host, seen };
}

describe("a cloud window's synced folder condition", () => {
  test('holds for a cloud editor window and its note window while the agent reports the folder and runs', () => {
    const { condition } = rig();

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
    expect(condition.holdsFor(NOTE_WINDOW)).toBe(true);
  });

  test('does not hold for a window of another brain without sync, or for a window that is not a cloud window', () => {
    const { condition } = rig();

    expect(condition.holdsFor(OTHER_BRAIN_WINDOW)).toBe(false);
    expect(condition.holdsFor(LOCAL_WINDOW)).toBe(false);
  });

  test.each(['connecting', 'could-not-start', 'newer-host', 'unverified'] as const)(
    'does not hold while the background host is %s, though the agent still lists the folder',
    (status) => {
      const { condition } = rig({ host: hostAt(status) });

      expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
    },
  );

  test('does not hold in an app with no background host', () => {
    const { condition } = rig({ host: null });

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
  });

  test('a paused binding still holds while the agent runs', () => {
    const { condition } = rig({
      states: new Map([[BRAIN_A, folderState(BRAIN_A, { pauseReason: 'disk-full' } as never)]]),
    });

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
  });
});

describe('when the synced folder condition changes', () => {
  test('turning folder sync off drops the condition and announces the change', () => {
    const { condition, folderBindings, seen } = rig();

    folderBindings.emit(BRAIN_A, null);

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
    expect(seen).toEqual([false]);
  });

  test('turning folder sync on brings the condition back and announces the change', () => {
    const { condition, folderBindings, seen } = rig({ states: new Map() });
    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);

    folderBindings.emit(BRAIN_A, folderState(BRAIN_A));

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
    expect(seen).toEqual([true]);
  });

  test('folder state events that leave the folder synced announce nothing', () => {
    const { condition, folderBindings, seen } = rig();
    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);

    folderBindings.emit(BRAIN_A, folderState(BRAIN_A, { phase: 'syncing', pending: 3 }));
    folderBindings.emit(BRAIN_A, folderState(BRAIN_A, { pending: 0 }));

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
    expect(seen).toEqual([]);
  });

  test('the background host reporting running again announces nothing', () => {
    const { host, seen } = rig();
    if (host === null) throw new Error('rig without a host');

    host.set('running');

    expect(seen).toEqual([]);
  });

  test('the background host stopping and running again each announce a change', () => {
    const { host, seen } = rig();
    if (host === null) throw new Error('rig without a host');

    host.set('could-not-start');
    expect(seen).toEqual([false]);

    host.set('running');
    expect(seen).toEqual([false, true]);
  });

  test('an older agent that rejects the query drops the condition until the background host status changes', async () => {
    let relayed = false;
    const { condition, resolver, host, seen } = rig({
      query: async () => {
        if (!relayed)
          throw new ControlError('unsupported', 'Method syncedLocation is not relayed.');
        return { kind: 'synced', folder: '/Users/someone/Knowledge', relPath: '', entry: 'folder' };
      },
    });
    if (host === null) throw new Error('rig without a host');

    await resolver.resolve(EDITOR_WINDOW, { kind: 'root' });

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
    expect(seen).toEqual([false]);

    relayed = true;
    host.set('could-not-start');
    expect(seen.at(-1)).toBe(false);
    host.set('running');

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
    expect(seen.at(-1)).toBe(true);
  });

  test('a query that fails for another reason leaves the condition alone', async () => {
    const { condition, resolver, seen } = rig({
      query: async () => {
        throw new ControlError('unreachable', 'The background host is not answering.');
      },
    });

    await resolver.resolve(EDITOR_WINDOW, { kind: 'root' });

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
    expect(seen).toEqual([]);
  });

  test('disposing stops following the agent and the background host', () => {
    const { condition, folderBindings, host } = rig();
    if (host === null) throw new Error('rig without a host');
    const followingState = folderBindings.listenerCount();

    condition.dispose();
    const heard: boolean[] = [];
    condition.onChange(() => heard.push(condition.holdsFor(EDITOR_WINDOW)));
    host.set('could-not-start');
    folderBindings.emit(BRAIN_A, null);

    expect(folderBindings.listenerCount()).toBe(followingState - 1);
    expect(heard).toEqual([]);
  });
});

type RelayListener = Parameters<
  Parameters<typeof createRemoteFolderBindingManager>[0]['subscribe']
>[0];

describe('the synced folder condition over the folder state the background host relays', () => {
  test("follows the agent's relayed state and never main's saved binding copy", () => {
    let relay: RelayListener = () => undefined;
    const remote = createRemoteFolderBindingManager({
      request: () => Promise.reject(new Error('no relayed call is expected')),
      roots: {
        loadBindings: () => [
          { projectUrl: BRAIN_A, folder: '/Users/someone/Knowledge', principalId: 'principal-a' },
        ],
        currentPrincipal: () => 'principal-a',
        stagingRoots: {
          locate: () => '/tmp/staging',
          record: () => undefined,
          recorded: () => false,
          forget: () => undefined,
          list: () => [],
        },
        realpath: (folder) => folder,
        logger: { error: () => undefined },
      },
      subscribe: (listener) => {
        relay = listener;
        return () => undefined;
      },
    });
    const host = hostAt('running');
    const resolver = createSyncedItemResolver({
      windows: { cloudWindowSpec: () => spec(BRAIN_A) },
      folderBindings: remote,
      backgroundHost: host,
      logger: { info: () => undefined, warn: () => undefined },
    });
    const condition = createSyncedFolderCondition({
      windows: { cloudWindowSpec: (id) => (id === EDITOR_WINDOW ? spec(BRAIN_A) : null) },
      folderBindings: remote,
      agent: resolver,
    });
    disposers.push(
      () => condition.dispose(),
      () => resolver.dispose(),
      () => remote.dispose(),
    );
    const seen: boolean[] = [];
    disposers.push(condition.onChange(() => seen.push(condition.holdsFor(EDITOR_WINDOW))));

    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);

    relay({ kind: 'state', projectUrl: BRAIN_A, state: folderState(BRAIN_A) });
    relay({ kind: 'state', projectUrl: BRAIN_A, state: null });

    expect(seen).toEqual([true, false]);
    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
  });
});

const BRAIN_WITHOUT_WINDOW = 'https://cloud.example/brains/33333333-3333-4333-8333-333333333333';
const DOCS = 1_000;

function syncSnapshot(brainUrl: string, fields: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: brainUrl,
    folder: '/Users/someone/Knowledge',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: 1_000,
    updatedAt: 1_000,
    ...fields,
  };
}

function activityRow(index: number, kind: CloudFolderActivityKind): CloudFolderActivityRow {
  return {
    id: `row-${index}`,
    path: `notes/doc-${index}.md`,
    kind,
    at: 1_000 + index,
    detail: null,
    reason: null,
    unseen: false,
  };
}

function initialSync(brainUrl: string, docs: number): CloudFolderState[] {
  const states = [
    syncSnapshot(brainUrl, {
      phase: 'downloading',
      progress: { done: 0, total: docs },
      lastSyncedAt: null,
      updatedAt: 0,
    }),
  ];
  for (let doc = 1; doc <= docs; doc += 1) {
    const last = doc === docs;
    states.push(
      syncSnapshot(brainUrl, {
        phase: 'downloading',
        progress: { done: doc, total: docs },
        activity: doc === 1 ? [] : [activityRow(doc - 1, 'downloaded')],
        lastSyncedAt: null,
        updatedAt: 2 * doc - 1,
      }),
      syncSnapshot(brainUrl, {
        phase: last ? 'up-to-date' : 'downloading',
        progress: last ? null : { done: doc, total: docs },
        activity: [activityRow(doc, 'downloaded')],
        lastSyncedAt: last ? 2 * doc : null,
        updatedAt: 2 * doc,
      }),
    );
  }
  return states;
}

function ongoingActivity(brainUrl: string, edits: number): CloudFolderState[] {
  const states = [syncSnapshot(brainUrl)];
  for (let edit = 1; edit <= edits; edit += 1) {
    states.push(
      syncSnapshot(brainUrl, {
        phase: 'syncing',
        pending: 1,
        activity: [activityRow(edit, 'syncing')],
        updatedAt: 1_000 + 2 * edit,
      }),
      syncSnapshot(brainUrl, {
        activity: [activityRow(edit, 'reached-cloud')],
        lastSyncedAt: 1_001 + 2 * edit,
        updatedAt: 1_001 + 2 * edit,
      }),
    );
  }
  states.push(
    syncSnapshot(brainUrl, { phase: 'offline', reachable: false, pending: 2 }),
    syncSnapshot(brainUrl, { phase: 'syncing', pending: 2 }),
    syncSnapshot(brainUrl, { phase: 'paused', pauseReason: 'disk-full', pending: 2 }),
    syncSnapshot(brainUrl, { phase: 'syncing', pending: 2 }),
    syncSnapshot(brainUrl, {
      phase: 'error',
      lastError: 'The cloud refused an upload.',
      unseen: 1,
      activity: [activityRow(edits + 1, 'error')],
    }),
    syncSnapshot(brainUrl),
  );
  return states;
}

interface HostListedFolder {
  readonly projectUrl: string;
  readonly folder: string;
  readonly principalId: string | null;
  readonly state: CloudFolderState | null;
}

function relayedCondition() {
  let relayFrame: RelayListener = () => undefined;
  let hostListing: readonly HostListedFolder[] | null = null;
  const remote = createRemoteFolderBindingManager({
    request: (kind) =>
      kind === 'folder-states' && hostListing !== null
        ? Promise.resolve(hostListing)
        : Promise.reject(new Error('no relayed call is expected')),
    roots: {
      loadBindings: () => [],
      currentPrincipal: () => 'principal-a',
      stagingRoots: {
        locate: (brainUrl, account) => ({
          projectUrl: brainUrl,
          account,
          root: '/tmp/staging',
          folder: '/tmp/staging/files',
        }),
        record: () => undefined,
        recorded: () => false,
        forget: () => undefined,
        list: () => [],
      },
      realpath: (folder) => folder,
      logger: { error: () => undefined },
    },
    subscribe: (listener) => {
      relayFrame = listener;
      return () => undefined;
    },
  });
  const windows = new Map<number, CloudWindowSpec>([
    [EDITOR_WINDOW, spec(BRAIN_A)],
    [NOTE_WINDOW, spec(BRAIN_A)],
    [OTHER_BRAIN_WINDOW, spec(BRAIN_B)],
  ]);
  const runtime = {
    cloudWindowSpec: (id: number | undefined) =>
      id === undefined ? null : (windows.get(id) ?? null),
    currentPrincipal: () => 'principal-a',
  };
  const host = hostAt('running');
  const resolver = createSyncedItemResolver({
    windows: runtime,
    folderBindings: remote,
    backgroundHost: host,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const condition = createSyncedFolderCondition({
    windows: runtime,
    folderBindings: remote,
    agent: resolver,
  });
  disposers.push(
    () => condition.dispose(),
    () => resolver.dispose(),
    () => remote.dispose(),
  );
  return {
    remote,
    host,
    condition,
    relay(brainUrl: string, state: CloudFolderState | null) {
      relayFrame({ kind: 'state', projectUrl: brainUrl, state });
    },
    hostLists(folders: readonly HostListedFolder[]) {
      hostListing = folders;
    },
    answersAtEachAnnouncement(webContentsId: number) {
      const answers: boolean[] = [];
      disposers.push(condition.onChange(() => answers.push(condition.holdsFor(webContentsId))));
      return answers;
    },
  };
}

describe('the synced folder condition over relayed folder states that leave its answer unchanged', () => {
  test.each([
    {
      activity: `the initial sync of ${DOCS} documents`,
      stream: () => initialSync(BRAIN_A, DOCS),
    },
    {
      activity: 'ongoing activity on a synced folder',
      stream: () => ongoingActivity(BRAIN_A, DOCS),
    },
  ])(
    '$activity announces only when folder sync turns on and off, never for the snapshots in between',
    ({ stream }) => {
      const { condition, relay, answersAtEachAnnouncement } = relayedCondition();
      const editor = answersAtEachAnnouncement(EDITOR_WINDOW);
      const states = stream();

      for (const state of states) relay(BRAIN_A, state);
      expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
      relay(BRAIN_A, null);

      expect(editor, `announcements for ${states.length} relayed states with sync on`).toHaveLength(
        2,
      );
      expect(editor).toEqual([true, false]);
    },
  );

  test.each([
    { shown: 'shown in another window', project: BRAIN_B },
    { shown: 'shown in no window', project: BRAIN_WITHOUT_WINDOW },
  ])(
    "another brain's sync progress, $shown, announces nothing, and this brain's sync turning off still does",
    ({ project: brain }) => {
      const { remote, condition, relay, answersAtEachAnnouncement } = relayedCondition();
      const [bound, ...progress] = initialSync(brain, DOCS);
      if (bound === undefined) throw new Error('an initial sync with no first state');
      relay(BRAIN_A, syncSnapshot(BRAIN_A));
      relay(brain, bound);
      expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);
      expect(remote.getState(brain)).not.toBeNull();
      const editor = answersAtEachAnnouncement(EDITOR_WINDOW);

      for (const state of progress) relay(brain, state);

      expect(
        editor,
        `announcements for ${progress.length} relayed states of ${brain}`,
      ).toHaveLength(0);

      relay(BRAIN_A, null);

      expect(editor).toEqual([false]);
    },
  );
});

describe('the synced folder condition across a background host reconnect', () => {
  test('a project the reconnected host lists as unsynced announces once when its sync resumes, never for the snapshots after', async () => {
    const { remote, host, condition, relay, hostLists, answersAtEachAnnouncement } =
      relayedCondition();
    relay(BRAIN_A, syncSnapshot(BRAIN_A));
    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(true);

    host.set('could-not-start');
    hostLists([
      {
        projectUrl: BRAIN_A,
        folder: '/Users/someone/Knowledge',
        principalId: 'principal-a',
        state: null,
      },
      {
        projectUrl: BRAIN_A,
        folder: '/Users/someone/Knowledge (other account)',
        principalId: 'principal-b',
        state: null,
      },
    ]);
    await remote.refresh();
    host.set('running');
    expect(remote.getState(BRAIN_A)).toBeNull();
    expect(condition.holdsFor(EDITOR_WINDOW)).toBe(false);
    const editor = answersAtEachAnnouncement(EDITOR_WINDOW);
    const resumed = ongoingActivity(BRAIN_A, DOCS);

    for (const state of resumed) relay(BRAIN_A, state);

    expect(
      editor,
      `announcements for ${resumed.length} relayed states after the reconnect`,
    ).toHaveLength(1);
    expect(editor).toEqual([true]);
  });
});

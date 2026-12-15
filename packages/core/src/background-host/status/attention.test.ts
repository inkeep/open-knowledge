import { describe, expect, test } from 'vitest';
import { CLOUD_FOLDER_STUCK_REASONS, type CloudFolderStuckReason } from '../../desktop-bridge.ts';
import { SYNC_GRAY_AFTER_MS, SYNC_GREEN_SHOWN_MS, SYNC_RED_AFTER_MS } from '../../sync-tone.ts';
import { createMenuAttentionClock, type MenuAttention, menuSignal } from './attention.ts';
import {
  buildMenuModel,
  type MenuFolderSync,
  type MenuModelFacts,
  menuFolderSync,
} from './model.ts';

const synced = (overrides: Partial<MenuFolderSync> = {}): MenuFolderSync => ({
  phase: 'up-to-date',
  pending: 0,
  lastSyncedAt: null,
  pauseReason: null,
  ...overrides,
});

const facts = (
  sync: MenuFolderSync | null = synced(),
  overrides: Partial<MenuModelFacts> = {},
): MenuModelFacts => ({
  product: 'OpenKnowledge Cloud',
  mcp: { state: 'ready', localUrl: null, port: 24819 },
  agents: [],
  local: [],
  cloud: { reach: 'online', projects: [] },
  folders: [
    { id: 'kb', name: 'Team KB', folder: '/Users/me/kb', url: null, sync, lastTouched: null },
  ],
  ...overrides,
});

const paused = (pauseReason: MenuFolderSync['pauseReason'], holds: string[] = []) =>
  synced({ phase: 'paused', pauseReason, holds });

const stuckWith = (reason: CloudFolderStuckReason) =>
  synced({
    phase: 'needs-attention',
    stuck: [{ relPath: 'notes/a.md', reason, limitBytes: null }],
  });

describe('menuSignal: does it fix itself, or does it need the person?', () => {
  test('a Cloud brain list refused because this app is too old needs an update, with no folder bound', () => {
    expect(
      menuSignal(
        facts(null, { cloud: { reach: 'unavailable', outdated: true, projects: [] }, folders: [] }),
      ),
    ).toEqual({ tone: 'red', needs: [{ kind: 'host-too-old', folder: null }], offline: false });
    expect(
      menuSignal(facts(null, { cloud: { reach: 'unavailable', projects: [] }, folders: [] })),
    ).toEqual({ tone: 'none' });
  });

  test.each([
    ['signed out', paused('signed-out'), 'sign-in', null],
    ['sign-in refused after renewal', paused('auth'), 'sign-in', null],
    ['folder missing', paused('folder-missing'), 'folder-missing', 'kb'],
    ['an older beta last synced it', paused('sync-state-outdated'), 'sync-state-outdated', 'kb'],
    ['its sync records are damaged', paused('sync-state-damaged'), 'sync-state-damaged', 'kb'],
    ['folder missing as a hold', paused(null, ['root-missing']), 'folder-missing', 'kb'],
    ['disk full', paused('disk-full'), 'disk-full', 'kb'],
    ['too many documents', paused('cap'), 'cap', 'kb'],
    ['another process holds the folder', paused('locked'), 'locked', 'kb'],
    ['changes waiting for review', paused(null, ['bulk-review-required']), 'review-changes', 'kb'],
    ['Cloud wants a newer app', paused('host-too-old'), 'host-too-old', null],
    ['protocol upgrade hold', paused(null, ['protocol-upgrade-required']), 'host-too-old', null],
    ['Cloud storage full', stuckWith('project-storage-full'), 'storage-full', 'kb'],
    ['page storage limit', stuckWith('page-storage-limit'), 'storage-full', 'kb'],
  ] as const)('%s needs the person', (_name, sync, kind, folder) => {
    expect(menuSignal(facts(sync))).toEqual({
      tone: 'red',
      needs: [{ kind, folder: folder === null ? null : { id: folder, name: 'Team KB' } }],
      offline: false,
    });
  });

  test('a shared MCP port in use and an account-wide sign-out need the person', () => {
    expect(
      menuSignal(facts(synced(), { mcp: { state: 'port-in-use', localUrl: null, port: 1 } })),
    ).toEqual({ tone: 'red', needs: [{ kind: 'port-in-use', folder: null }], offline: false });
    expect(
      menuSignal(facts(null, { cloud: { reach: 'signed-out', signedOut: true, projects: [] } })),
    ).toEqual({ tone: 'red', needs: [{ kind: 'sign-in', folder: null }], offline: false });
  });

  test('a folder whose sync stopped needs the person, ahead of its other needs', () => {
    expect(menuSignal(facts(synced({ phase: 'error', stopped: true })))).toEqual({
      tone: 'red',
      needs: [{ kind: 'sync-stopped', folder: { id: 'kb', name: 'Team KB' } }],
      offline: false,
    });
  });

  test('a folder stops needing nothing only while it retries; once a Restart is what is left, it needs the person', () => {
    const host = (
      state: Partial<Parameters<typeof menuFolderSync>[0]>,
    ): Parameters<typeof menuFolderSync>[0] => ({
      phase: 'error',
      pending: 0,
      lastSyncedAt: null,
      pauseReason: null,
      safety: null,
      stuck: [],
      ...state,
    });
    const need = (state: Partial<Parameters<typeof menuFolderSync>[0]>) =>
      menuSignal(facts(menuFolderSync(host(state))));
    const stopped = {
      tone: 'red',
      needs: [{ kind: 'sync-stopped', folder: { id: 'kb', name: 'Team KB' } }],
      offline: false,
    };
    expect(need({ startRetry: 'stopped', restartable: true })).toEqual(stopped);
    expect(need({ phase: 'paused', pauseReason: 'crashed', restartable: true })).toEqual(stopped);
    expect(need({ startRetry: 'waiting', restartable: false })).toEqual({ tone: 'none' });
    expect(need({ startRetry: 'starting', restartable: false })).toEqual({ tone: 'none' });
    expect(need({ restartable: false })).toEqual({ tone: 'none' });
    expect(
      need({
        phase: 'paused',
        pauseReason: 'folder-missing',
        startRetry: 'stopped',
        restartable: true,
      }),
    ).toEqual({
      tone: 'red',
      needs: [{ kind: 'folder-missing', folder: { id: 'kb', name: 'Team KB' } }],
      offline: false,
    });
  });

  test('a Git pause needs the person and carries the pause; a busy repository fixes itself', () => {
    const pause = { kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'draft' } as const;
    expect(menuSignal(facts(synced({ phase: 'paused', gitPause: pause })))).toEqual({
      tone: 'red',
      needs: [{ kind: 'git-paused', folder: { id: 'kb', name: 'Team KB' }, pause }],
      offline: false,
    });
    expect(
      menuSignal(
        facts(
          synced({
            phase: 'paused',
            gitPause: { kind: 'busy', lockedBranch: 'main', checkedOutBranch: 'main' },
          }),
        ),
      ),
    ).toEqual({ tone: 'none' });
  });

  test('a chat never needs the person, whatever its state', () => {
    const chat = (id: string, chatState: 'working' | 'needs-you' | 'ready') => ({
      id,
      name: `Chat ${id}`,
      clientName: 'claude-code',
      lastSeen: 1,
      chatState,
      cwd: null,
      pid: null,
      inApp: true,
      threadId: id,
      projectSelector: null,
      projectId: null,
      project: null,
      projectName: null,
    });
    expect(
      menuSignal(
        facts(synced(), {
          agents: [chat('a', 'working'), chat('b', 'needs-you'), chat('c', 'ready')],
        }),
      ),
    ).toEqual({ tone: 'none' });
  });

  test('every phase that fixes itself says nothing', () => {
    const quiet = [
      synced(),
      synced({ phase: 'starting' }),
      synced({ phase: 'syncing', pending: 4 }),
      synced({ phase: 'downloading', pending: 4 }),
      synced({ phase: 'repairing' }),
      synced({ phase: 'paused', connecting: true, holds: ['access-unavailable'] }),
      synced({ phase: 'error', retrying: true }),
      paused('crashed'),
      null,
    ];
    for (const sync of quiet) expect(menuSignal(facts(sync))).toEqual({ tone: 'none' });
  });

  test('no per-file stuck reason other than storage reaches the menu', () => {
    for (const reason of CLOUD_FOLDER_STUCK_REASONS) {
      if (reason === 'project-storage-full' || reason === 'page-storage-limit') continue;
      expect(menuSignal(facts(stuckWith(reason))), reason).toEqual({ tone: 'none' });
    }
  });

  test('offline is gray; a need on this Mac outranks it, a need only Cloud can clear waits for it', () => {
    const offline = { cloud: { reach: 'offline' as const, projects: [] } };
    expect(menuSignal(facts(synced({ phase: 'offline', pending: 2 }), offline))).toEqual({
      tone: 'gray',
    });
    expect(menuSignal(facts(paused('disk-full'), offline))).toEqual({
      tone: 'red',
      needs: [{ kind: 'disk-full', folder: { id: 'kb', name: 'Team KB' } }],
      offline: true,
    });
    for (const sync of [
      paused('signed-out'),
      stuckWith('project-storage-full'),
      paused('host-too-old'),
    ])
      expect(menuSignal(facts(sync, offline))).toEqual({ tone: 'gray' });
    expect(
      menuSignal(facts(null, { cloud: { reach: 'offline', signedOut: true, projects: [] } })),
    ).toEqual({ tone: 'gray' });
  });

  test('every need is listed once, ranked so the one that unblocks the rest comes first', () => {
    const model = facts(paused('disk-full'), {
      mcp: { state: 'port-in-use', localUrl: null, port: 1 },
      cloud: { reach: 'online', signedOut: true, projects: [] },
      folders: [
        ...facts().folders.map((binding) => ({ ...binding, sync: paused('disk-full') })),
        {
          id: 'other',
          name: 'Other KB',
          folder: '/Users/me/other',
          url: null,
          sync: paused('signed-out'),
          lastTouched: null,
        },
      ],
    });
    expect(menuSignal(model)).toEqual({
      tone: 'red',
      needs: [
        { kind: 'sign-in', folder: null },
        { kind: 'disk-full', folder: { id: 'kb', name: 'Team KB' } },
        { kind: 'port-in-use', folder: null },
      ],
      offline: false,
    });
  });
});

describe('createMenuAttentionClock: a state shows only once it has lasted', () => {
  const GRAY = facts(null, { cloud: { reach: 'offline', projects: [] } });
  const NONE = facts(null);
  const RED = facts(null, { cloud: { reach: 'online', signedOut: true, projects: [] } });
  const start = 1_000_000;

  const run = (steps: readonly (readonly [number, MenuModelFacts])[]): MenuAttention['tone'][] => {
    const clock = createMenuAttentionClock();
    return steps.map(([at, model]) => clock.observe(model, start + at).tone);
  };

  test('offline turns gray after the shared 3 s, not before', () => {
    expect(
      run([
        [0, GRAY],
        [SYNC_GRAY_AFTER_MS - 1, GRAY],
        [SYNC_GRAY_AFTER_MS, GRAY],
      ]),
    ).toEqual(['none', 'none', 'gray']);
  });

  test('a network blip shorter than 3 s changes nothing, before or after', () => {
    expect(
      run([
        [0, NONE],
        [100, GRAY],
        [SYNC_GRAY_AFTER_MS - 1, NONE],
        [SYNC_GRAY_AFTER_MS + 1, NONE],
      ]),
    ).toEqual(['none', 'none', 'none', 'none']);
  });

  test('a needs-you state turns red after the shared 60 s; a sign-in renewed sooner shows nothing', () => {
    expect(
      run([
        [0, RED],
        [SYNC_RED_AFTER_MS - 1, RED],
        [SYNC_RED_AFTER_MS, RED],
      ]),
    ).toEqual(['none', 'none', 'red']);
    expect(
      run([
        [0, RED],
        [SYNC_RED_AFTER_MS - 1, NONE],
        [SYNC_RED_AFTER_MS + 1, NONE],
      ]),
    ).toEqual(['none', 'none', 'none']);
  });

  test('back online after gray is green for 3 s, then nothing', () => {
    const back = SYNC_GRAY_AFTER_MS + 10_000;
    expect(
      run([
        [0, GRAY],
        [SYNC_GRAY_AFTER_MS, GRAY],
        [back, NONE],
        [back + SYNC_GREEN_SHOWN_MS - 1, NONE],
        [back + SYNC_GREEN_SHOWN_MS, NONE],
      ]),
    ).toEqual(['none', 'gray', 'green', 'green', 'none']);
  });

  test('a red that clears shows no green: green is only for coming back online', () => {
    expect(
      run([
        [0, RED],
        [SYNC_RED_AFTER_MS, RED],
        [SYNC_RED_AFTER_MS + 1, NONE],
      ]),
    ).toEqual(['none', 'red', 'none']);
  });

  test('a different need restarts the wait', () => {
    const other = facts(paused('disk-full'));
    expect(
      run([
        [0, RED],
        [SYNC_RED_AFTER_MS - 1, other],
        [SYNC_RED_AFTER_MS + 1, other],
        [2 * SYNC_RED_AFTER_MS - 1, other],
      ]),
    ).toEqual(['none', 'none', 'none', 'red']);
  });

  test('nextAt names the instant the shown state will change, so the host can push it then', () => {
    const clock = createMenuAttentionClock();
    expect(clock.nextAt()).toBeNull();
    clock.observe(GRAY, start);
    expect(clock.nextAt()).toBe(start + SYNC_GRAY_AFTER_MS);
    clock.observe(GRAY, start + SYNC_GRAY_AFTER_MS);
    expect(clock.nextAt()).toBeNull();
    clock.observe(NONE, start + 10_000);
    expect(clock.nextAt()).toBe(start + 10_000 + SYNC_GREEN_SHOWN_MS);
    clock.observe(NONE, start + 10_000 + SYNC_GREEN_SHOWN_MS);
    expect(clock.nextAt()).toBeNull();
    clock.observe(RED, start + 20_000);
    expect(clock.nextAt()).toBe(start + 20_000 + SYNC_RED_AFTER_MS);
  });
});

describe('createMenuAttentionClock: each condition keeps its own time', () => {
  const start = 1_000_000;
  const online = { reach: 'online' as const, projects: [] };
  const offline = { reach: 'offline' as const, projects: [] };
  const portInUse = { state: 'port-in-use' as const, localUrl: null, port: 1 };

  const observe = (steps: readonly (readonly [number, MenuModelFacts])[]): MenuAttention[] => {
    const clock = createMenuAttentionClock();
    return steps.map(([at, model]) => clock.observe(model, start + at));
  };

  test('a red already showing stays while a higher-ranked need waits its minute, and keeps showing once that clears', () => {
    const port = facts(null, { mcp: portInUse });
    const portAndSignedOut = facts(null, {
      mcp: portInUse,
      cloud: { ...online, signedOut: true },
    });
    const portRed: MenuAttention = {
      tone: 'red',
      needs: [{ kind: 'port-in-use', folder: null }],
      offline: false,
    };
    expect(
      observe([
        [0, port],
        [SYNC_RED_AFTER_MS, port],
        [SYNC_RED_AFTER_MS + 1_000, portAndSignedOut],
        [SYNC_RED_AFTER_MS + 11_000, port],
      ]),
    ).toEqual([{ tone: 'none' }, portRed, portRed, portRed]);
  });

  test('an outage already gray stays gray while a need on this Mac waits its minute, then both show', () => {
    const away = facts(null, { cloud: offline });
    const awayAndDiskFull = facts(paused('disk-full'), { cloud: offline });
    const shown = observe([
      [0, away],
      [SYNC_GRAY_AFTER_MS, away],
      [SYNC_GRAY_AFTER_MS + 1_000, awayAndDiskFull],
      [SYNC_GRAY_AFTER_MS + 30_000, awayAndDiskFull],
      [SYNC_GRAY_AFTER_MS + 1_000 + SYNC_RED_AFTER_MS, awayAndDiskFull],
    ]);
    expect(shown.map((attention) => attention.tone)).toEqual([
      'none',
      'gray',
      'gray',
      'gray',
      'red',
    ]);
    expect(shown.at(-1)).toEqual({
      tone: 'red',
      needs: [{ kind: 'disk-full', folder: { id: 'kb', name: 'Team KB' } }],
      offline: true,
    });
  });

  test('a red with Cloud out of reach owes green once Cloud is proven reachable again', () => {
    const awayAndDiskFull = facts(paused('disk-full'), { cloud: offline });
    expect(
      observe([
        [0, awayAndDiskFull],
        [SYNC_RED_AFTER_MS, awayAndDiskFull],
        [SYNC_RED_AFTER_MS + 1_000, facts(null, { cloud: online })],
      ]).map((attention) => attention.tone),
    ).toEqual(['none', 'red', 'green']);
  });

  test('a need that lasted shows alone while a newer need waits its own minute, then both show ranked', () => {
    const diskFull = facts(paused('disk-full'));
    const both = facts(paused('disk-full'), { mcp: portInUse });
    const shown = observe([
      [0, diskFull],
      [SYNC_RED_AFTER_MS, both],
      [2 * SYNC_RED_AFTER_MS - 1, both],
      [2 * SYNC_RED_AFTER_MS, both],
    ]);
    expect(
      shown.map((attention) =>
        attention.tone === 'red' ? attention.needs.map((need) => need.kind) : attention.tone,
      ),
    ).toEqual(['none', ['disk-full'], ['disk-full'], ['disk-full', 'port-in-use']]);
  });

  test('a folder problem keeps its minute when the brain list arrives and gives the brain its listed name', () => {
    const build = (listed: boolean) =>
      buildMenuModel({
        product: 'OpenKnowledge Cloud',
        activity: { agents: () => [], lastTouched: () => null },
        local: [],
        cloud: {
          ...online,
          origin: null,
          projects: listed
            ? [{ id: 'cloud:acme/kb', name: 'Team KB', backendId: 'b-1', selector: 'acme/kb' }]
            : [],
        },
        folders: new Map([['b-1', { folder: '/Users/me/kb', sync: paused('folder-missing') }]]),
      });
    expect(
      observe([
        [0, build(false)],
        [SYNC_RED_AFTER_MS / 2, build(true)],
        [SYNC_RED_AFTER_MS, build(true)],
      ]).at(-1),
    ).toEqual({
      tone: 'red',
      needs: [{ kind: 'folder-missing', folder: { id: 'cloud:acme/kb', name: 'Team KB' } }],
      offline: false,
    });
  });

  test('Cloud coming back while a newer need waits spends the green then, not when that need later clears', () => {
    const away = facts(null, { cloud: offline });
    const backWithDiskFull = facts(paused('disk-full'), { cloud: online });
    const back = facts(null, { cloud: online });
    const reconnectedAt = SYNC_GRAY_AFTER_MS + 1_000;
    expect(
      observe([
        [0, away],
        [SYNC_GRAY_AFTER_MS, away],
        [reconnectedAt, backWithDiskFull],
        [reconnectedAt + SYNC_GREEN_SHOWN_MS + 1_000, back],
      ]).map((attention) => attention.tone),
    ).toEqual(['none', 'gray', 'none', 'none']);
  });

  test('nextAt is the earliest pending condition', () => {
    const clock = createMenuAttentionClock();
    clock.observe(facts(paused('disk-full'), { cloud: offline }), start);
    expect(clock.nextAt()).toBe(start + SYNC_GRAY_AFTER_MS);
    clock.observe(facts(paused('disk-full'), { cloud: offline }), start + SYNC_GRAY_AFTER_MS);
    expect(clock.nextAt()).toBe(start + SYNC_RED_AFTER_MS);
  });

  test('two missing folders turn red after their minute however activity reorders them, listing the same folders', () => {
    const missing = {
      folder: '/x',
      sync: paused('folder-missing'),
    };
    const model = (lastUsed: 'a' | 'b') =>
      buildMenuModel({
        product: 'OpenKnowledge Cloud',
        activity: { agents: () => [], lastTouched: (id) => (id === lastUsed ? 2 : 1) },
        local: [],
        cloud: { ...online, origin: null },
        folders: new Map([
          ['a', { ...missing, folder: '/a' }],
          ['b', { ...missing, folder: '/b' }],
        ]),
      });
    const [, , atMinute, later] = observe([
      [0, model('a')],
      [SYNC_RED_AFTER_MS / 2, model('b')],
      [SYNC_RED_AFTER_MS, model('a')],
      [SYNC_RED_AFTER_MS * 1.5, model('b')],
    ]);
    expect(atMinute).toMatchObject({
      tone: 'red',
      needs: [{ kind: 'folder-missing' }, { kind: 'folder-missing' }],
    });
    const folders = (attention: MenuAttention | undefined) =>
      attention?.tone === 'red' ? attention.needs.map((need) => need.folder?.id).toSorted() : [];
    expect(folders(atMinute)).toEqual(['a', 'b']);
    expect(folders(later)).toEqual(['a', 'b']);
  });

  test.each([
    ['the brain list answers', facts(null, { cloud: online })],
    ['a folder reaches Cloud', facts(synced(), { cloud: { reach: 'unavailable', projects: [] } })],
  ])(
    'after gray, an answer that proves nothing shows no green; green waits until %s',
    (_name, reached) => {
      const away = facts(null, { cloud: offline });
      const inconclusive = facts(null, { cloud: { reach: 'unavailable', projects: [] } });
      expect(
        observe([
          [0, away],
          [SYNC_GRAY_AFTER_MS, away],
          [10_000, inconclusive],
          [11_000, reached],
          [11_000 + SYNC_GREEN_SHOWN_MS, reached],
        ]).map((attention) => attention.tone),
      ).toEqual(['none', 'gray', 'none', 'green', 'none']);
    },
  );
});

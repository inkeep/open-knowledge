import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { isCloudBrainKey } from '../../src/main/cloud/types.ts';
import {
  ACCOUNT,
  cloudBrain,
  localBrain,
  workspace,
} from '../../src/main/landing/references.test-helper.ts';
import {
  addRecentBrain,
  addRecentCloudBrain,
  addRecentFile,
  backupV0RecentProjects,
  clearRecentBrains,
  cloudAttachmentFolderOf,
  dockOwnerKey,
  dockStateOf,
  emptyState,
  forgetBrainRecords,
  forgetRecentCloudBrains,
  getTerminalDockState,
  noteWindowBoundsOf,
  type PersistedWindowBounds,
  parseAppState,
  recordRecentBrain,
  removeRecentBrain,
  restoreNeedsDiskProbe,
  restoreSurvivorPath,
  type SaveAppStateFs,
  type SavedWindow,
  saveAppStateToDir,
  setBrainWindowBounds,
  setCloudAttachmentFolder,
  setDockStateOf,
  setLastUsedBrainParent,
  setNoteWindowBounds,
  setNoteWindowBoundsOf,
  setSavedWindows,
  setTerminalDockState,
  windowRestoreKey,
} from '../../src/main/state-store.ts';

describe('state-store (recent brains + LRU)', () => {
  test('addRecentBrain prepends to empty list', () => {
    const next = addRecentBrain(emptyState(), '/tmp/p1', 'p1');
    expect(next.recentProjects.length).toBe(1);
    expect(next.recentProjects[0]?.path).toBe('/tmp/p1');
    expect(next.recentProjects[0]?.name).toBe('p1');
    expect(next.lastOpenedProject).toBe('/tmp/p1');
  });

  test('addRecentBrain moves existing entry to front', () => {
    let s = addRecentBrain(emptyState(), '/tmp/a', 'a');
    s = addRecentBrain(s, '/tmp/b', 'b');
    s = addRecentBrain(s, '/tmp/a', 'a');
    expect(s.recentProjects.map((p) => p.path)).toEqual(['/tmp/a', '/tmp/b']);
    expect(s.lastOpenedProject).toBe('/tmp/a');
  });

  test('LRU caps at 20 entries', () => {
    let s = emptyState();
    for (let i = 0; i < 25; i++) {
      s = addRecentBrain(s, `/tmp/p${i}`, `p${i}`);
    }
    expect(s.recentProjects.length).toBe(20);
    expect(s.recentProjects[0]?.path).toBe('/tmp/p24');
    expect(s.recentProjects.find((p) => p.path === '/tmp/p0')).toBeUndefined();
  });

  test('removeRecentBrain drops the entry', () => {
    let s = addRecentBrain(emptyState(), '/tmp/a', 'a');
    s = addRecentBrain(s, '/tmp/b', 'b');
    const next = removeRecentBrain(s, '/tmp/a');
    expect(next.recentProjects.map((p) => p.path)).toEqual(['/tmp/b']);
    expect(next.lastOpenedProject).toBe('/tmp/b');
  });

  test('removeRecentBrain clears lastOpenedProject when it matches', () => {
    let s = addRecentBrain(emptyState(), '/tmp/a', 'a');
    s = addRecentBrain(s, '/tmp/b', 'b');
    s = addRecentBrain(s, '/tmp/a', 'a');
    const next = removeRecentBrain(s, '/tmp/a');
    expect(next.recentProjects.map((p) => p.path)).toEqual(['/tmp/b']);
    expect(next.lastOpenedProject).toBe(null);
  });

  test('parseAppState returns null for non-object input', () => {
    expect(parseAppState('not state')).toBeNull();
    expect(parseAppState(null)).toBeNull();
    expect(parseAppState(42)).toBeNull();
  });
});

describe('state-store (terminal full-restart state)', () => {
  test('defaults legacy state to a hidden dock with no tabs', () => {
    const parsed = parseAppState({ recentBrains: [] });
    expect(parsed?.terminalDockStates).toEqual({});
    expect(getTerminalDockState(parsed ?? emptyState(), '/tmp/project')).toEqual({
      terminalVisible: false,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
      agentPanelVisible: false,
    });
  });

  test("round-trips a brain's visibility, tab order, and active tab under its key", () => {
    const owner = { kind: 'brain', brain: localBrain(1) } as const;
    const state = setDockStateOf(emptyState(), owner, {
      terminalVisible: true,
      terminalSnapshot: {
        tabs: [
          { ordinal: 2, customLabel: 'Build' },
          { ordinal: 1, customLabel: null },
        ],
        activeOrdinal: 1,
      },
      agentPanelVisible: false,
    });
    const parsed = parseAppState(JSON.parse(JSON.stringify(state)));
    expect(dockStateOf(parsed ?? emptyState(), owner)).toEqual(dockStateOf(state, owner));
    expect(dockStateOf(state, owner).terminalVisible).toBe(true);
  });

  test("a lone file's dock memory is kept on its path, and a record kept on a brain's folder path is not read", () => {
    const file = { kind: 'lone-file', path: '/notes/todo.md' } as const;
    const shown = {
      terminalVisible: true,
      terminalSnapshot: { tabs: [{ ordinal: 1, customLabel: null }], activeOrdinal: 1 },
      agentPanelVisible: false,
    };
    const parsed = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [dockOwnerKey(file)]: shown,
        '/Users/me/notes': shown,
        'https://cloud.example/brains/3f2504e0-4f89-41d3-9a0c-000000000001': shown,
      },
    });
    expect(Object.keys(parsed?.terminalDockStates ?? {})).toEqual(['/notes/todo.md']);
    expect(dockStateOf(parsed ?? emptyState(), file)).toEqual(shown);
  });

  test('drops legacy layout fields while coercing tab metadata at the persistence boundary', () => {
    const parsed = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [dockOwnerKey({ kind: 'brain', brain: localBrain(1) })]: {
          terminalVisible: 'yes',
          placement: 'sideways',
          rightWidth: 100,
          terminalSnapshot: {
            tabs: [
              { ordinal: 2, customLabel: 'Build' },
              { ordinal: 2, customLabel: 'duplicate' },
              { ordinal: -1, customLabel: null },
            ],
            activeOrdinal: 99,
          },
        },
      },
    });
    expect(dockStateOf(parsed ?? emptyState(), { kind: 'brain', brain: localBrain(1) })).toEqual({
      terminalVisible: false,
      terminalSnapshot: {
        tabs: [{ ordinal: 2, customLabel: 'Build' }],
        activeOrdinal: null,
      },
      agentPanelVisible: false,
    });
  });

  test("each tab's working folder and launch identity are read back after a restart", () => {
    const owner = { kind: 'brain', brain: localBrain(1) } as const;
    const state = setDockStateOf(emptyState(), owner, {
      terminalVisible: true,
      terminalSnapshot: {
        tabs: [
          {
            ordinal: 1,
            customLabel: null,
            cwd: '/Users/me/notes/drafts',
            launch: { kind: 'cli', cli: 'claude' },
          },
          { ordinal: 2, customLabel: 'Status' },
          { ordinal: 3, customLabel: null, cwd: '/Users/me/notes' },
        ],
        activeOrdinal: 1,
      },
      agentPanelVisible: false,
    });
    const parsed = parseAppState(JSON.parse(JSON.stringify(state)));
    expect(dockStateOf(parsed ?? emptyState(), owner).terminalSnapshot).toEqual({
      tabs: [
        {
          ordinal: 1,
          customLabel: null,
          cwd: '/Users/me/notes/drafts',
          launch: { kind: 'cli', cli: 'claude' },
        },
        { ordinal: 2, customLabel: 'Status' },
        { ordinal: 3, customLabel: null, cwd: '/Users/me/notes' },
      ],
      activeOrdinal: 1,
    });
  });

  test('a malformed folder or launch identity is dropped while its tab is kept', () => {
    const owner = { kind: 'brain', brain: localBrain(1) } as const;
    const parsed = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [dockOwnerKey(owner)]: {
          terminalVisible: true,
          terminalSnapshot: {
            tabs: [
              {
                ordinal: 1,
                customLabel: 'relative',
                cwd: 'notes/drafts',
                launch: { kind: 'cli', cli: 'vim' },
              },
              {
                ordinal: 2,
                customLabel: 'typed',
                cwd: 42,
                launch: { kind: 'command', commandId: 'x'.repeat(65) },
              },
              {
                ordinal: 3,
                customLabel: 'nul',
                cwd: '/Users/me/\u0000x',
                launch: { kind: 'shell' },
              },
              {
                ordinal: 4,
                customLabel: 'kept',
                cwd: '/Users/me',
                launch: { kind: 'cli', cli: 'codex' },
              },
            ],
            activeOrdinal: 4,
          },
        },
      },
    });
    expect(dockStateOf(parsed ?? emptyState(), owner).terminalSnapshot).toEqual({
      tabs: [
        { ordinal: 1, customLabel: 'relative' },
        { ordinal: 2, customLabel: 'typed' },
        { ordinal: 3, customLabel: 'nul' },
        {
          ordinal: 4,
          customLabel: 'kept',
          cwd: '/Users/me',
          launch: { kind: 'cli', cli: 'codex' },
        },
      ],
      activeOrdinal: 4,
    });
  });

  test('a record saved while the editor was hidden reads back without that choice', () => {
    const owner = { kind: 'brain', brain: localBrain(1) } as const;
    const parsed = parseAppState({
      recentBrains: [],
      terminalDockStates: {
        [dockOwnerKey(owner)]: {
          terminalVisible: true,
          agentPanelVisible: true,
          editorVisible: false,
        },
      },
    });
    expect(dockStateOf(parsed ?? emptyState(), owner)).toEqual({
      terminalVisible: true,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
      agentPanelVisible: true,
    });
  });

  test('removing a recent brain also removes its terminal state', () => {
    let state = addRecentBrain(emptyState(), '/tmp/project', 'project');
    state = setTerminalDockState(state, '/tmp/project', {
      terminalVisible: true,
      terminalSnapshot: { tabs: [{ ordinal: 1, customLabel: null }], activeOrdinal: 1 },
      agentPanelVisible: false,
    });
    expect(removeRecentBrain(state, '/tmp/project').terminalDockStates).toEqual({});
  });
});

describe('the state file keys windows and recent brains on identity', () => {
  const FRAME: PersistedWindowBounds = {
    x: 40,
    y: 60,
    width: 1200,
    height: 800,
    isMaximized: false,
    isFullScreen: false,
  };

  function saveAndRead(state: ReturnType<typeof emptyState>): Record<string, unknown> {
    const userDataDir = mkdtempSync(join(tmpdir(), 'ok-state-identity-'));
    try {
      expect(saveAppStateToDir(userDataDir, state)).toBe(true);
      return JSON.parse(readFileSync(join(userDataDir, 'state.json'), 'utf-8'));
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  }

  test('a state file in the form the desktop writes before identities is not set aside: its kept fields load, and its recents, last open brain, saved windows and frames per brain are not read', () => {
    const parsed = parseAppState({
      recentBrains: [
        { path: '/work/notes', name: 'notes', lastOpenedAt: '2026-11-12T09:00:00.000Z' },
        {
          path: 'https://cloud.example/brains/0f6c2b8e-5d1a-4c47-9a39-0d0b1c2d3e4f',
          name: 'Team Wiki',
          lastOpenedAt: '2026-11-11T09:00:00.000Z',
          kind: 'cloud',
        },
      ],
      lastUsedBrainParent: '/work',
      lastOpenedProject: '/work/notes',
      pendingWindowRestore: [{ kind: 'project', projectPath: '/work/notes' }],
      projectWindowBounds: { '/work/notes': FRAME },
      terminalLayout: { placement: 'right' },
      schemaVersion: 1,
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.recentBrains).toEqual([]);
    expect(parsed?.savedWindows).toBeNull();
    expect(parsed?.recentProjects).toEqual([]);
    expect(parsed?.lastOpenedProject).toBeNull();
    expect(parsed?.pendingWindowRestore).toBeNull();
    expect(parsed?.projectWindowBounds).toEqual({});
    expect(parsed?.lastUsedProjectParent).toBe('/work');
    expect(parsed?.terminalLayout).toEqual({ placement: 'right' });
  });

  test('the first v1 save and restart leave the original v0 folder backup intact', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-v0-projects-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const backup = join(dir, 'v0-recent-projects.json');
    const available = { name: 'Notes', path: tmpdir() };
    const missing = { name: 'Notes', path: join(dir, 'moved') };
    const v0 = {
      lastSeenVersion: '0.89.23-beta.1',
      recentProjects: [
        { ...available, lastOpenedAt: '2026-12-16', gitRemoteUrl: 'https://example.org/repo' },
        null,
        { ...missing, lastOpenedAt: '2026-12-15', missing: true },
      ],
    };
    backupV0RecentProjects(dir, v0);
    const original = readFileSync(backup, 'utf8');
    expect(JSON.parse(original)).toEqual([available, missing]);

    const state = parseAppState(v0);
    assert(state);
    expect(saveAppStateToDir(dir, { ...state, lastSeenVersion: '1.0.0-beta.1' })).toBe(true);
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    expect(saved).not.toHaveProperty('recentProjects');
    expect(saved.recentBrains).toEqual([]);
    backupV0RecentProjects(dir, saved);
    backupV0RecentProjects(dir, { recentProjects: [available] });
    expect(readFileSync(backup, 'utf8')).toBe(original);
  });

  test('an interrupted write leaves no partial backup and the next load can retry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-v0-retry-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const v0 = { recentProjects: [{ name: 'Notes', path: join(dir, 'Notes') }] };

    backupV0RecentProjects(dir, v0, (file) => {
      writeFileSync(file, '[');
      throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    });
    expect(readdirSync(dir)).toEqual([]);

    backupV0RecentProjects(dir, v0);
    const backup = readFileSync(join(dir, 'v0-recent-projects.json'), 'utf8');
    expect(JSON.parse(backup)).toEqual(v0.recentProjects);
  });

  test('an empty or invalid list leaves room for a later v0 backup', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-no-v0-projects-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    backupV0RecentProjects(dir, { recentBrains: [] });
    backupV0RecentProjects(dir, { recentProjects: [] });
    backupV0RecentProjects(dir, { recentProjects: [{ name: 'Notes', path: 'relative' }] });
    expect(existsSync(join(dir, 'v0-recent-projects.json'))).toBe(false);
  });

  test('a state file with no recent brains list keeps its folder sync and settings, and its earlier recents are not read', () => {
    const binding = {
      projectUrl: 'https://cloud.example/brains/0f6c2b8e-5d1a-4c47-9a39-0d0b1c2d3e4f',
      folder: '/work/wiki',
      principalId: 'principal-a',
    };
    const parsed = parseAppState({
      recentProjects: [{ path: '/work/notes', name: 'notes', lastOpenedAt: '2026-11-12' }],
      cloudFolders: [binding],
    });
    expect(parsed?.recentBrains).toEqual([]);
    expect(parsed?.recentProjects).toEqual([]);
    expect(parsed?.cloudFolders).toEqual([binding]);
  });

  test('a file is read as the app state when it holds any field the state file writes, and set aside otherwise', () => {
    expect(parseAppState({ schemaVersion: 1 })).not.toBeNull();
    expect(parseAppState({ theirApp: true, windows: [1, 2, 3] })).toBeNull();
    expect(parseAppState({})).toBeNull();
    expect(parseAppState([])).toBeNull();
    expect(parseAppState('state')).toBeNull();
    expect(parseAppState(null)).toBeNull();
  });

  test('a saved state writes recent brains and saved windows by identity, and none of the earlier records', () => {
    const windows: SavedWindow[] = [
      { kind: 'main', target: { kind: 'brain', brain: localBrain(1) }, bounds: FRAME },
      { kind: 'lone-file', path: '/notes/todo.md', bounds: null },
    ];
    let state = recordRecentBrain(emptyState(), {
      brain: localBrain(1),
      name: 'Notes',
      openedAt: '2026-11-16T10:00:00.000Z',
    });
    state = setSavedWindows(state, windows);
    state = addRecentBrain(state, '/work/notes', 'notes');
    state = setBrainWindowBounds(state, '/work/notes', FRAME);
    state = setLastUsedBrainParent(state, '/work');
    const saved = saveAndRead(state);
    expect(saved.recentBrains).toEqual([
      { brain: localBrain(1), name: 'Notes', openedAt: '2026-11-16T10:00:00.000Z' },
    ]);
    expect(saved.savedWindows).toEqual(windows);
    expect(saved.lastUsedBrainParent).toBe('/work');
    for (const earlier of [
      'recentProjects',
      'lastOpenedProject',
      'pendingWindowRestore',
      'projectWindowBounds',
      'lastUsedProjectParent',
    ]) {
      expect(Object.keys(saved)).not.toContain(earlier);
    }
  });

  test('recent brains and saved windows round-trip through a save and a load', () => {
    const windows: SavedWindow[] = [
      { kind: 'main', target: { kind: 'brain', brain: cloudBrain(2) }, bounds: FRAME },
      {
        kind: 'main',
        target: { kind: 'brain', brain: cloudBrain(3), path: '/acme/roadmap' },
        bounds: null,
      },
      { kind: 'main', target: { kind: 'home', place: workspace('ws_one') }, bounds: null },
      { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: FRAME },
      { kind: 'main', target: null, bounds: null },
      { kind: 'lone-file', path: '/notes/todo.md', bounds: FRAME },
      {
        kind: 'note',
        brain: cloudBrain(2),
        path: storedDocumentPath('plans/q3.md'),
        bounds: FRAME,
      },
    ];
    const state = setSavedWindows(
      recordRecentBrain(
        recordRecentBrain(emptyState(), {
          brain: localBrain(1),
          name: 'Notes',
          openedAt: '2026-11-16T10:00:00.000Z',
        }),
        { brain: cloudBrain(2), name: 'Team Wiki', openedAt: '2026-11-16T11:00:00.000Z' },
      ),
      windows,
    );
    const reloaded = parseAppState(saveAndRead(state));
    expect(reloaded?.recentBrains).toEqual(state.recentBrains);
    expect(reloaded?.savedWindows).toEqual(windows);
  });

  test('an entry that does not parse is dropped while the others load', () => {
    const parsed = parseAppState({
      recentBrains: [
        { brain: localBrain(1), name: 'Notes', openedAt: '2026-11-16T10:00:00.000Z' },
        {
          brain: { host: 'cloud', brainId: localBrain(3).brainId },
          name: 'No server',
          openedAt: 'x',
        },
        { path: '/work/notes', name: 'notes', lastOpenedAt: '2026-11-12' },
        'not an entry',
      ],
      savedWindows: [
        { kind: 'main', target: { kind: 'brain', brain: localBrain(1) }, bounds: { x: 'wide' } },
        { kind: 'main', target: { kind: 'brain', brain: { host: 'device' } } },
        { kind: 'project', projectPath: '/work/notes' },
        { kind: 'lone-file', path: '' },
      ],
    });
    expect(parsed?.recentBrains.map(({ name }) => name)).toEqual(['Notes']);
    expect(parsed?.savedWindows).toEqual([
      { kind: 'main', target: { kind: 'brain', brain: localBrain(1) }, bounds: null },
    ]);
  });

  test('recording a brain moves it to the front once, keeps twenty, and clearing empties the list', () => {
    let state = emptyState();
    for (let n = 1; n <= 22; n += 1) {
      state = recordRecentBrain(state, {
        brain: localBrain(n),
        name: `Brain ${n}`,
        openedAt: '2026-11-16T10:00:00.000Z',
      });
    }
    state = recordRecentBrain(state, {
      brain: localBrain(10),
      name: 'Renamed',
      openedAt: '2026-11-16T12:00:00.000Z',
    });
    expect(state.recentBrains).toHaveLength(20);
    expect(state.recentBrains[0]).toEqual({
      brain: localBrain(10),
      name: 'Renamed',
      openedAt: '2026-11-16T12:00:00.000Z',
    });
    expect(state.recentBrains.filter(({ name }) => name === 'Brain 10')).toEqual([]);
    expect(clearRecentBrains(state).recentBrains).toEqual([]);
  });

  test("a sign-out of one Cloud drops that Cloud's brains and keeps This Mac's", () => {
    let state = recordRecentBrain(emptyState(), {
      brain: localBrain(1),
      name: 'Notes',
      openedAt: '2026-11-16T10:00:00.000Z',
    });
    state = recordRecentBrain(state, {
      brain: cloudBrain(2),
      name: 'Team Wiki',
      openedAt: '2026-11-16T11:00:00.000Z',
    });
    expect(forgetRecentCloudBrains(state, ACCOUNT.server).recentBrains).toEqual([
      { brain: localBrain(1), name: 'Notes', openedAt: '2026-11-16T10:00:00.000Z' },
    ]);
  });

  test('forgetting a brain drops its recent entry, every saved window that showed it, its pop-out frame and its dock memory', () => {
    let state = recordRecentBrain(emptyState(), {
      brain: localBrain(1),
      name: 'Deleted',
      openedAt: '2026-11-16T10:00:00.000Z',
    });
    state = recordRecentBrain(state, {
      brain: localBrain(2),
      name: 'Kept',
      openedAt: '2026-11-16T11:00:00.000Z',
    });
    state = setSavedWindows(state, [
      { kind: 'main', target: { kind: 'brain', brain: localBrain(1) }, bounds: null },
      { kind: 'main', target: { kind: 'brain', brain: localBrain(2) }, bounds: null },
      { kind: 'main', target: { kind: 'brain', brain: localBrain(1) }, bounds: FRAME },
      {
        kind: 'note',
        brain: localBrain(1),
        path: storedDocumentPath('notes/today.md'),
        bounds: null,
      },
      { kind: 'main', target: null, bounds: null },
    ]);
    state = setNoteWindowBoundsOf(state, localBrain(1), FRAME);
    state = setNoteWindowBoundsOf(state, localBrain(2), FRAME);
    state = setDockStateOf(
      state,
      { kind: 'brain', brain: localBrain(1) },
      {
        terminalVisible: true,
        terminalSnapshot: { tabs: [], activeOrdinal: null },
        agentPanelVisible: false,
      },
    );
    const forgotten = forgetBrainRecords(state, localBrain(1));
    expect(noteWindowBoundsOf(forgotten, localBrain(1))).toBeUndefined();
    expect(noteWindowBoundsOf(forgotten, localBrain(2))).toEqual(FRAME);
    expect(forgotten.terminalDockStates).toEqual({});
    expect(forgotten.recentBrains.map(({ name }) => name)).toEqual(['Kept']);
    expect(forgotten.savedWindows).toEqual([
      { kind: 'main', target: { kind: 'brain', brain: localBrain(2) }, bounds: null },
      { kind: 'main', target: null, bounds: null },
    ]);
  });
});

describe('saveAppStateToDir (atomic write via tmp + rename)', () => {
  test('fs call order is write-tmp → rename-tmp-to-canonical (atomicity invariant)', () => {
    const calls: Array<{ op: string; path: string }> = [];
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => true),
      mkdirSync: vi.fn(() => undefined),
      writeFileSync: vi.fn((p: string) => {
        calls.push({ op: 'write', path: p });
      }) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn((from: string, to: string) => {
        calls.push({ op: 'rename', path: `${from}->${to}` });
      }) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => undefined) as unknown as SaveAppStateFs['unlinkSync'],
    };
    saveAppStateToDir('/fake/userdata', emptyState(), fs, {
      error: () => {},
    });
    expect(calls.length).toBe(2);
    expect(calls[0]?.op).toBe('write');
    expect(calls[0]?.path).toContain('state.json.tmp-');
    expect(calls[1]?.op).toBe('rename');
    expect(calls[1]?.path).toMatch(/state\.json\.tmp-.*->.*state\.json$/);
  });

  test('renameSync failure → cleanup attempt + error log (does NOT throw)', () => {
    const errorLog = vi.fn(() => {});
    const unlinkSpy = vi.fn(() => {});
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => true),
      mkdirSync: vi.fn(() => undefined),
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {
        throw new Error('EACCES: permission denied');
      }) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: unlinkSpy as unknown as SaveAppStateFs['unlinkSync'],
    };
    expect(() =>
      saveAppStateToDir('/fake/userdata', emptyState(), fs, { error: errorLog }),
    ).not.toThrow();
    expect(errorLog).toHaveBeenCalled();
    expect(unlinkSpy).toHaveBeenCalled();
  });

  test('mkdirSync failure → outer catch logs "userData setup failed"', () => {
    const errorMessages: string[] = [];
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn(() => {
        throw new Error('EROFS: read-only fs');
      }),
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {}) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => {}) as unknown as SaveAppStateFs['unlinkSync'],
    };
    saveAppStateToDir('/fake/userdata', emptyState(), fs, {
      error: (msg: string) => {
        errorMessages.push(msg);
      },
    });
    expect(errorMessages.some((m) => m.includes('userData setup failed'))).toBe(true);
  });

  test('creates userDataDir when absent', () => {
    const mkdirSpy = vi.fn(() => undefined);
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => false),
      mkdirSync: mkdirSpy,
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {}) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => {}) as unknown as SaveAppStateFs['unlinkSync'],
    };
    saveAppStateToDir('/fake/userdata', emptyState(), fs, { error: () => {} });
    expect(mkdirSpy).toHaveBeenCalledWith('/fake/userdata', { recursive: true });
  });

  test('returns true on successful persist', () => {
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => true),
      mkdirSync: vi.fn(() => undefined),
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {}) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => {}) as unknown as SaveAppStateFs['unlinkSync'],
    };
    const result = saveAppStateToDir('/fake/userdata', emptyState(), fs, { error: () => {} });
    expect(result).toBe(true);
  });

  test('returns false when renameSync throws', () => {
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => true),
      mkdirSync: vi.fn(() => undefined),
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {
        throw new Error('EACCES');
      }) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => undefined) as unknown as SaveAppStateFs['unlinkSync'],
    };
    const result = saveAppStateToDir('/fake/userdata', emptyState(), fs, { error: () => {} });
    expect(result).toBe(false);
  });

  test('lastUsedProjectParent: defaults to null on a fresh state', () => {
    expect(emptyState().lastUsedProjectParent).toBeNull();
  });

  test('lastUsedProjectParent: setter immutably updates state', () => {
    const next = setLastUsedBrainParent(emptyState(), '/Users/alice/Notes');
    expect(next.lastUsedProjectParent).toBe('/Users/alice/Notes');
    expect(next.recentProjects).toEqual([]);
    expect(next.schemaVersion).toBe(1);
  });

  test('lastUsedProjectParent: parseAppState round-trips a valid string', () => {
    const payload = { recentBrains: [], lastUsedBrainParent: '/Users/alice/Notes' };
    const parsed = parseAppState(JSON.parse(JSON.stringify(payload)));
    expect(parsed?.lastUsedProjectParent).toBe('/Users/alice/Notes');
  });

  test('lastUsedProjectParent: a file an earlier version saved under lastUsedProjectParent still reads, and the brain key wins when both are present', () => {
    const earlier = { recentBrains: [], lastUsedProjectParent: '/Users/alice/Earlier' };
    expect(parseAppState(earlier)?.lastUsedProjectParent).toBe('/Users/alice/Earlier');
    const both = { ...earlier, lastUsedBrainParent: '/Users/alice/Notes' };
    expect(parseAppState(both)?.lastUsedProjectParent).toBe('/Users/alice/Notes');
  });

  test('lastUsedProjectParent: parseAppState coerces non-string to null', () => {
    const corrupted = { recentBrains: [], lastUsedBrainParent: 42 };
    const parsed = parseAppState(JSON.parse(JSON.stringify(corrupted)));
    expect(parsed?.lastUsedProjectParent).toBeNull();
  });

  test('lastUsedProjectParent: parseAppState coerces empty string to null', () => {
    const payload = { recentBrains: [], lastUsedBrainParent: '' };
    const parsed = parseAppState(JSON.parse(JSON.stringify(payload)));
    expect(parsed?.lastUsedProjectParent).toBeNull();
  });

  test('returns false when userData mkdir throws', () => {
    const fs: SaveAppStateFs = {
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn(() => {
        throw new Error('EROFS');
      }),
      writeFileSync: vi.fn(() => {}) as unknown as SaveAppStateFs['writeFileSync'],
      renameSync: vi.fn(() => {}) as unknown as SaveAppStateFs['renameSync'],
      unlinkSync: vi.fn(() => {}) as unknown as SaveAppStateFs['unlinkSync'],
    };
    const result = saveAppStateToDir('/fake/userdata', emptyState(), fs, { error: () => {} });
    expect(result).toBe(false);
  });
});

describe('state-store (recentFiles — durable loose-file LRU)', () => {
  test('emptyState seeds recentFiles as an empty list', () => {
    expect(emptyState().recentFiles).toEqual([]);
  });

  test('addRecentFile prepends and does NOT touch lastOpenedProject', () => {
    const withBrain = addRecentBrain(emptyState(), '/tmp/proj', 'proj');
    const next = addRecentFile(withBrain, '/notes/todo.md', 'todo.md');
    expect(next.recentFiles.length).toBe(1);
    expect(next.recentFiles[0]?.path).toBe('/notes/todo.md');
    expect(next.recentFiles[0]?.name).toBe('todo.md');
    expect(next.lastOpenedProject).toBe('/tmp/proj');
  });

  test('addRecentFile moves an existing entry to the front', () => {
    let s = addRecentFile(emptyState(), '/notes/a.md', 'a.md');
    s = addRecentFile(s, '/notes/b.md', 'b.md');
    s = addRecentFile(s, '/notes/a.md', 'a.md');
    expect(s.recentFiles.map((f) => f.path)).toEqual(['/notes/a.md', '/notes/b.md']);
  });

  test('addRecentFile caps the list at 20 (LRU eviction)', () => {
    let s = emptyState();
    for (let i = 0; i < 25; i++) {
      s = addRecentFile(s, `/notes/f${i}.md`, `f${i}.md`);
    }
    expect(s.recentFiles.length).toBe(20);
    expect(s.recentFiles[0]?.path).toBe('/notes/f24.md');
    expect(s.recentFiles.find((f) => f.path === '/notes/f0.md')).toBeUndefined();
  });

  test('parseAppState round-trips recentFiles and drops invalid entries', () => {
    const parsed = parseAppState({
      recentBrains: [],
      recentFiles: [
        { path: '/notes/a.md', name: 'a.md', lastOpenedAt: '2026-07-20T00:00:00Z' },
        { path: '', name: 'empty', lastOpenedAt: '2026-07-20T00:00:00Z' },
        { path: '/notes/a.md', name: 'dup', lastOpenedAt: '2026-07-21T00:00:00Z' },
        { path: '/notes/b.md', name: 'b.md' },
        'nonsense',
      ],
    });
    expect(parsed?.recentFiles).toEqual([
      { path: '/notes/a.md', name: 'a.md', lastOpenedAt: '2026-07-20T00:00:00Z' },
    ]);
  });

  test('parseAppState defaults a legacy state.json without recentFiles to []', () => {
    const parsed = parseAppState({ recentBrains: [] });
    expect(parsed?.recentFiles).toEqual([]);
  });
});

describe('state-store (projectWindowBounds — per-project window frame memory)', () => {
  const BOUNDS: PersistedWindowBounds = {
    x: 320,
    y: 152,
    width: 1280,
    height: 800,
    isMaximized: false,
    isFullScreen: false,
  };

  test('emptyState seeds an empty map', () => {
    expect(emptyState().projectWindowBounds).toEqual({});
  });

  test('setBrainWindowBounds immutably records a frame', () => {
    const original = emptyState();
    const next = setBrainWindowBounds(original, '/tmp/a', BOUNDS);
    expect(next.projectWindowBounds['/tmp/a']).toEqual(BOUNDS);
    expect(original.projectWindowBounds).toEqual({});
  });

  test('setBrainWindowBounds overwrites a prior frame for the same key', () => {
    let s = setBrainWindowBounds(emptyState(), '/tmp/a', BOUNDS);
    s = setBrainWindowBounds(s, '/tmp/a', { ...BOUNDS, x: 640, isMaximized: true });
    expect(s.projectWindowBounds['/tmp/a']).toEqual({ ...BOUNDS, x: 640, isMaximized: true });
  });

  test('removeRecentBrain drops the window-bounds entry alongside the recent entry', () => {
    let s = addRecentBrain(emptyState(), '/tmp/a', 'a');
    s = setBrainWindowBounds(s, '/tmp/a', BOUNDS);
    s = setBrainWindowBounds(s, '/tmp/b', BOUNDS);
    const next = removeRecentBrain(s, '/tmp/a');
    expect(next.projectWindowBounds['/tmp/a']).toBeUndefined();
    expect(next.projectWindowBounds['/tmp/b']).toEqual(BOUNDS);
  });
});

describe('state-store (noteWindowBounds — per-project pop-out frame memory)', () => {
  const FRAME: PersistedWindowBounds = {
    x: 2400,
    y: 120,
    width: 900,
    height: 1000,
    isMaximized: false,
    isFullScreen: false,
  };

  test('emptyState seeds an empty map', () => {
    expect(emptyState().noteWindowBounds).toEqual({});
  });

  test('setNoteWindowBounds immutably records a frame', () => {
    const original = emptyState();
    const next = setNoteWindowBounds(original, '/tmp/a', FRAME);

    expect(next.noteWindowBounds['/tmp/a']).toEqual(FRAME);
    expect(original.noteWindowBounds).toEqual({});
  });

  test('the pop-out slot is independent of the brain window frame', () => {
    let s = setBrainWindowBounds(emptyState(), '/tmp/a', {
      ...FRAME,
      x: 0,
      y: 0,
    });
    s = setNoteWindowBounds(s, '/tmp/a', FRAME);

    expect(s.projectWindowBounds['/tmp/a']?.x).toBe(0);
    expect(s.noteWindowBounds['/tmp/a']?.x).toBe(2400);
  });

  test("a brain's pop-out frame round-trips under the brain's key, and frames kept on today's paths are not read", () => {
    const s = setNoteWindowBoundsOf(emptyState(), cloudBrain(1), FRAME);
    const reparsed = parseAppState(
      JSON.parse(
        JSON.stringify({
          ...s,
          noteWindowBounds: {
            ...s.noteWindowBounds,
            '/tmp/a': FRAME,
            'https://cloud.example/brains/3f2504e0-4f89-41d3-9a0c-000000000001': FRAME,
          },
        }),
      ),
    );

    expect(noteWindowBoundsOf(reparsed ?? emptyState(), cloudBrain(1))).toEqual(FRAME);
    expect(Object.keys(reparsed?.noteWindowBounds ?? {})).toHaveLength(1);
  });

  test('state written before the field existed parses to an empty map', () => {
    const legacy = { ...emptyState() } as Record<string, unknown>;
    delete legacy.noteWindowBounds;

    expect(parseAppState(legacy)?.noteWindowBounds).toEqual({});
  });

  test('a corrupt value coerces to an empty map rather than throwing', () => {
    const parsed = parseAppState({ ...emptyState(), noteWindowBounds: 'nonsense' });
    expect(parsed?.noteWindowBounds).toEqual({});
  });

  test('a corrupt entry is dropped while healthy siblings survive', () => {
    const parsed = parseAppState({
      ...emptyState(),
      noteWindowBounds: {
        [dockOwnerKey({ kind: 'brain', brain: localBrain(1) })]: FRAME,
        [dockOwnerKey({ kind: 'brain', brain: localBrain(2) })]: { x: 'no' },
      },
    });

    expect(noteWindowBoundsOf(parsed ?? emptyState(), localBrain(1))).toEqual(FRAME);
    expect(noteWindowBoundsOf(parsed ?? emptyState(), localBrain(2))).toBeUndefined();
  });

  test('removeRecentBrain clears the pop-out slot with everything else', () => {
    let s = setNoteWindowBounds(emptyState(), '/tmp/a', FRAME);
    s = setBrainWindowBounds(s, '/tmp/a', FRAME);
    s = removeRecentBrain(s, '/tmp/a');

    expect(s.noteWindowBounds['/tmp/a']).toBeUndefined();
    expect(s.projectWindowBounds['/tmp/a']).toBeUndefined();
  });

  test('the schema version is unchanged — the field is additive', () => {
    expect(setNoteWindowBounds(emptyState(), '/tmp/a', FRAME).schemaVersion).toBe(
      emptyState().schemaVersion,
    );
  });
});

describe('state-store (doc restore entries — popped-out note windows)', () => {
  const FRAME: PersistedWindowBounds = {
    x: 2400,
    y: 120,
    width: 900,
    height: 1000,
    isMaximized: false,
    isFullScreen: false,
  };
  const DOC = {
    kind: 'doc' as const,
    projectPath: '/tmp/a',
    path: 'notes/alpha.md',
    bounds: FRAME,
  };

  test('a doc key does not collide with its own brain window key', () => {
    expect(windowRestoreKey(DOC)).not.toBe(
      windowRestoreKey({ kind: 'project', projectPath: '/tmp/a' }),
    );
  });

  test('two pop-outs of one brain get distinct keys', () => {
    expect(windowRestoreKey(DOC)).not.toBe(windowRestoreKey({ ...DOC, path: 'notes/beta.md' }));
  });

  test('the survivor path for a pop-out is its brain folder, not its key', () => {
    expect(restoreSurvivorPath(DOC)).toBe('/tmp/a');
    expect(restoreSurvivorPath({ kind: 'project', projectPath: '/tmp/a' })).toBe('/tmp/a');
    expect(restoreSurvivorPath({ kind: 'file', filePath: '/tmp/loose.md' })).toBe('/tmp/loose.md');
  });
});

describe('cloud brain recents and restore', () => {
  const URL = 'https://ok.example.com/projects/abc-123';

  test('addRecentCloudBrain records the brain url and makes it last-opened', () => {
    const state = addRecentCloudBrain(emptyState(), URL, 'Team Wiki');
    expect(state.recentProjects[0]).toMatchObject({
      path: URL,
      name: 'Team Wiki',
      kind: 'cloud',
      projectUrl: URL,
    });
    expect(state.lastOpenedProject).toBe(URL);
  });

  test('addRecentCloudBrain de-duplicates by brain url', () => {
    let state = addRecentCloudBrain(emptyState(), URL, 'Team Wiki');
    state = addRecentCloudBrain(state, URL, 'Team Wiki (renamed)');
    expect(state.recentProjects.length).toBe(1);
    expect(state.recentProjects[0]?.name).toBe('Team Wiki (renamed)');
  });

  test('addRecentCloudBrain remembers the issuer and keeps it when reopened without one', () => {
    let state = addRecentCloudBrain(emptyState(), URL, 'Team Wiki', 'https://cp.inkeep.com/auth');
    expect(state.recentProjects[0]?.issuer).toBe('https://cp.inkeep.com/auth');
    state = addRecentCloudBrain(state, URL, 'Team Wiki');
    expect(state.recentProjects[0]?.issuer).toBe('https://cp.inkeep.com/auth');
  });

  test('removeRecentBrain drops a cloud recent by its url key', () => {
    const state = removeRecentBrain(addRecentCloudBrain(emptyState(), URL, 'Team Wiki'), URL);
    expect(state.recentProjects).toEqual([]);
    expect(state.lastOpenedProject).toBeNull();
  });

  test('a cloud RestoredWindow keys and survives without a disk probe', () => {
    const win = { kind: 'cloud', projectUrl: URL } as const;
    expect(windowRestoreKey(win)).toBe(URL);
    expect(restoreSurvivorPath(win)).toBe(URL);
    expect(restoreNeedsDiskProbe(win)).toBe(false);
    expect(restoreNeedsDiskProbe({ kind: 'project', projectPath: '/projects/a' })).toBe(true);
  });

  test('isCloudBrainKey separates urls from absolute paths', () => {
    expect(isCloudBrainKey(URL)).toBe(true);
    expect(isCloudBrainKey('http://localhost:5173/projects/x')).toBe(true);
    expect(isCloudBrainKey('/projects/https-not-a-url')).toBe(false);
  });
});

describe('cloud folder bindings', () => {
  const URL_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
  const URL_B = 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222';

  test('a fresh state has no bindings', () => {
    expect(emptyState().cloudFolders).toEqual([]);
  });

  test('bindings round-trip through parseAppState, and records saved before accounts were kept read as unowned', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudFolders: [
        { projectUrl: URL_A, folder: '/a' },
        { projectUrl: URL_A, folder: '/b', principalId: 'principal-b' },
      ],
    });
    expect(parsed?.cloudFolders).toEqual([
      { projectUrl: URL_A, folder: '/a', principalId: null },
      { projectUrl: URL_A, folder: '/b', principalId: 'principal-b' },
    ]);
  });

  test('a binding marked undrained keeps its mark through parseAppState, and a mark that is not true reads as unmarked', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudFolders: [
        { projectUrl: URL_A, folder: '/a', principalId: 'p-a', undrained: true },
        { projectUrl: URL_B, folder: '/b', principalId: 'p-a', undrained: 'yes' },
      ],
    });

    expect(parsed?.cloudFolders).toEqual([
      { projectUrl: URL_A, folder: '/a', principalId: 'p-a', undrained: true },
      { projectUrl: URL_B, folder: '/b', principalId: 'p-a' },
    ]);
  });

  test('state persisted before this field parses to an empty binding list', () => {
    const parsed = parseAppState({ recentBrains: [] });
    expect(parsed?.cloudFolders).toEqual([]);
  });

  test('malformed rows, duplicates and a non-array are dropped rather than thrown on', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudFolders: [
        null,
        { projectUrl: URL_A },
        { folder: '/a' },
        { projectUrl: '', folder: '/a' },
        { projectUrl: URL_A, folder: '/a' },
        { projectUrl: URL_A, folder: '/duplicate' },
        { projectUrl: URL_B, folder: '/a', principalId: 'principal-b' },
        { projectUrl: URL_A, folder: '/c', principalId: '' },
      ],
    });
    expect(parsed?.cloudFolders).toEqual([{ projectUrl: URL_A, folder: '/a', principalId: null }]);
    expect(parseAppState({ recentBrains: [], cloudFolders: 'nope' })?.cloudFolders).toEqual([]);
  });
});

describe('cloud attachment folders', () => {
  const URL_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
  const URL_B = 'https://cloud.example/brains/22222222-2222-4222-8222-222222222222';

  test('a fresh state knows no brain folder', () => {
    expect(cloudAttachmentFolderOf(emptyState(), URL_A)).toBeUndefined();
  });

  test('setCloudAttachmentFolder replaces only the named brain', () => {
    let state = setCloudAttachmentFolder(emptyState(), URL_A, 'assets');
    state = setCloudAttachmentFolder(state, URL_B, './');
    state = setCloudAttachmentFolder(state, URL_A, 'media');

    expect(cloudAttachmentFolderOf(state, URL_A)).toBe('media');
    expect(cloudAttachmentFolderOf(state, URL_B)).toBe('./');
  });

  test('a remembered folder survives a save and reload of the state file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-state-attachment-'));
    try {
      saveAppStateToDir(dir, setCloudAttachmentFolder(emptyState(), URL_A, 'assets'));
      const reloaded = parseAppState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
      expect(reloaded && cloudAttachmentFolderOf(reloaded, URL_A)).toBe('assets');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('state persisted before this field parses to no folders', () => {
    const parsed = parseAppState({ recentBrains: [] });
    expect(parsed?.cloudAttachmentFolders).toEqual({});
  });

  test('invalid folders, non-strings, empty keys and a non-object are dropped rather than thrown on', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudAttachmentFolders: {
        [URL_A]: ' assets ',
        [URL_B]: '../outside',
        'https://cloud.example/projects/drive': 'C:/Users/me',
        'https://cloud.example/projects/num': 7,
        '': 'assets',
      },
    });
    expect(parsed?.cloudAttachmentFolders).toEqual({ [URL_A]: 'assets' });
    expect(
      parseAppState({ recentBrains: [], cloudAttachmentFolders: ['assets'] })
        ?.cloudAttachmentFolders,
    ).toEqual({});
  });

  test('a lookup never answers an inherited property', () => {
    expect(cloudAttachmentFolderOf(emptyState(), 'constructor')).toBeUndefined();
  });
});

describe('a state file from before agent upload folders were removed', () => {
  const BRAIN = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
  const kept = {
    recentBrains: [],
    relaunchedForUpdate: true,
    cloudAttachmentFolders: { [BRAIN]: 'assets' },
  };

  test('loads the rest of its state unchanged and saves without the stored folder list', () => {
    const loaded = parseAppState({
      ...kept,
      cloudAgentUploadFolders: { [BRAIN]: ['/Users/me/Downloads'] },
    });
    if (loaded === null) throw new Error('the older state file did not load');
    expect(loaded).toEqual(parseAppState(kept));
    expect(loaded.relaunchedForUpdate).toBe(true);
    expect(cloudAttachmentFolderOf(loaded, BRAIN)).toBe('assets');
    const dir = mkdtempSync(join(tmpdir(), 'ok-state-agent-uploads-'));
    try {
      saveAppStateToDir(dir, loaded);
      const saved: unknown = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
      expect(saved).toMatchObject({ relaunchedForUpdate: true });
      expect(saved).not.toHaveProperty('cloudAgentUploadFolders');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cloud asset drops', () => {
  const URL_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
  const DIGEST = 'c'.repeat(64);

  test('drops the app wrote survive a save and reload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-state-asset-drops-'));
    try {
      const drop = { sha256: DIGEST, writtenMs: 1_700_000_000_000 };
      const staged = { ...drop, folder: '/Users/me/staging/files', root: 'staging' as const };
      const synced = { ...drop, folder: '/Users/me/Notes', root: 'folder' as const };
      saveAppStateToDir(dir, {
        ...emptyState(),
        cloudAssetDrops: {
          [URL_A]: { 'notes/shot.png': drop, 'staged.png': staged, 'synced.png': synced },
        },
      });
      const reloaded = parseAppState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
      expect(reloaded?.cloudAssetDrops).toEqual({
        [URL_A]: { 'notes/shot.png': drop, 'staged.png': staged, 'synced.png': synced },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('state persisted before this field parses to no drops', () => {
    expect(parseAppState({ recentBrains: [] })?.cloudAssetDrops).toEqual({});
  });

  test('malformed drops, empty keys and non-objects are dropped rather than thrown on', () => {
    const good = { sha256: DIGEST, writtenMs: 5 };
    const parsed = parseAppState({
      recentBrains: [],
      cloudAssetDrops: {
        [URL_A]: {
          'good.png': good,
          'short-digest.png': { ...good, sha256: 'abc' },
          'upper-digest.png': { ...good, sha256: DIGEST.toUpperCase() },
          'text-time.png': { ...good, writtenMs: '5' },
          'negative-time.png': { ...good, writtenMs: -1 },
          'missing-time.png': { sha256: DIGEST },
          'empty-folder.png': { ...good, folder: '' },
          'number-folder.png': { ...good, folder: 7 },
          'unknown-root.png': { ...good, folder: '/f', root: 'trash' },
          'root-without-folder.png': { ...good, root: 'staging' },
          '': good,
          'array.png': [good],
        },
        'https://cloud.example/projects/empty': { 'bad.png': { sha256: 'x', writtenMs: 1 } },
        'https://cloud.example/projects/list': [good],
        '': { 'good.png': good },
      },
    });
    expect(parsed?.cloudAssetDrops).toEqual({ [URL_A]: { 'good.png': good } });
    expect(parseAppState({ recentBrains: [], cloudAssetDrops: ['x'] })?.cloudAssetDrops).toEqual(
      {},
    );
  });
});

describe('cloud asset hand-offs waiting for a daemon', () => {
  const URL_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
  const HELD = {
    root: 'staging',
    folder: '/Users/me/Library/Application Support/OpenKnowledge/cloud-staging/a/b/files',
    relPath: 'notes/shot.png',
    sha256: 'd'.repeat(64),
    size: 2048,
    mtimeMs: 1_700_000_000_000,
    inode: '77',
    pageDocName: 'notes',
    pageId: 'doc-1',
    heldMs: 1_700_000_000_500,
  } as const;

  test('hand-offs survive a save and reload, with and without a page', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-state-asset-handoffs-'));
    try {
      const unlinked = {
        root: 'folder',
        folder: '/Users/me/Notes',
        relPath: 'sidebar.png',
        sha256: HELD.sha256,
        size: 10,
        mtimeMs: 1,
        inode: '2',
        pageDocName: null,
        heldMs: 3,
      } as const;
      saveAppStateToDir(dir, {
        ...emptyState(),
        cloudAssetHandoffs: { [URL_A]: [HELD, unlinked] },
      });
      const reloaded = parseAppState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
      expect(reloaded?.cloudAssetHandoffs).toEqual({ [URL_A]: [HELD, unlinked] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a hand-off an earlier version saved with a whole-number file ID reloads with that ID exactly', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudAssetHandoffs: { [URL_A]: [{ ...HELD, inode: 77 }] },
    });
    expect(parsed?.cloudAssetHandoffs).toEqual({ [URL_A]: [HELD] });
  });

  test('state persisted before this field parses to no hand-offs', () => {
    expect(parseAppState({ recentBrains: [] })?.cloudAssetHandoffs).toEqual({});
  });

  test('malformed hand-offs, empty keys and non-lists are dropped rather than thrown on', () => {
    const parsed = parseAppState({
      recentBrains: [],
      cloudAssetHandoffs: {
        [URL_A]: [
          HELD,
          { ...HELD, root: 'elsewhere' },
          { ...HELD, folder: '' },
          { ...HELD, relPath: '' },
          { ...HELD, sha256: 'abc' },
          { ...HELD, size: -1 },
          { ...HELD, inode: 'seventy-seven' },
          { ...HELD, inode: '077' },
          { ...HELD, inode: 2 ** 53 },
          { ...HELD, inode: -77 },
          { ...HELD, mtimeMs: Number.NaN },
          { ...HELD, heldMs: undefined },
          { ...HELD, pageDocName: '' },
          { ...HELD, pageId: '' },
          [HELD],
        ],
        'https://cloud.example/projects/object': { 'shot.png': HELD },
        '': [HELD],
      },
    });
    expect(parsed?.cloudAssetHandoffs).toEqual({ [URL_A]: [HELD] });
    expect(
      parseAppState({ recentBrains: [], cloudAssetHandoffs: ['x'] })?.cloudAssetHandoffs,
    ).toEqual({});
  });
});

describe('state-store (update notice history)', () => {
  test('a state.json without the update fields loads without a tombstone or dismissal', () => {
    const parsed = parseAppState({ recentBrains: [], schemaVersion: 1 });
    expect(parsed?.gaveUpOnVersion).toBeNull();
    expect(parsed?.dismissedUpdateVersion).toBeNull();
    expect(parsed?.schemaVersion).toBe(1);
  });

  test('the update fields round-trip', () => {
    const parsed = parseAppState({
      recentBrains: [],
      gaveUpOnVersion: '0.3.2',
      dismissedUpdateVersion: '0.3.3',
    });
    expect(parsed?.gaveUpOnVersion).toBe('0.3.2');
    expect(parsed?.dismissedUpdateVersion).toBe('0.3.3');
  });
});

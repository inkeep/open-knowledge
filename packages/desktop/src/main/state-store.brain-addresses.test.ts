import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { parseAppState, saveAppStateToDir } from './state-store';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const EARLIER = `https://cloud.example.com/projects/${BRAIN_ID}`;
const BRAIN = `https://cloud.example.com/brains/${BRAIN_ID}`;
const LOCAL = '/Users/me/notes';
const BOUNDS = { x: 10, y: 20, width: 800, height: 600, isMaximized: false, isFullScreen: false };
const SESSION = {
  updatedAt: '2026-11-01T00:00:00.000Z',
  panes: [
    { id: 'pane-main', openTabs: ['intro'], pinnedTabIds: [], activeTabId: 'intro', size: 100 },
  ],
  focusedPaneId: 'pane-main',
};
const DOCK = {
  terminalVisible: true,
  terminalSnapshot: { tabs: [], activeOrdinal: null },
  agentPanelVisible: true,
};
const DROP = { sha256: 'a'.repeat(64), writtenMs: 1 };
const HANDOFF = {
  root: 'staging',
  folder: '/userData/cloud-staging/aaaa/bbbb/files',
  relPath: 'shot.png',
  sha256: 'b'.repeat(64),
  size: 2,
  mtimeMs: 3,
  inode: '4',
  pageDocName: null,
  heldMs: 5,
};
const BINDING = { projectUrl: EARLIER, folder: '/Users/me/Cloud notes', principalId: 'user-1' };
const RECENTS = [
  {
    path: EARLIER,
    name: 'Handbook',
    lastOpenedAt: '2026-11-02T00:00:00.000Z',
    kind: 'cloud',
    projectUrl: EARLIER,
    issuer: 'https://auth.example.com',
  },
  { path: LOCAL, name: 'notes', lastOpenedAt: '2026-11-01T00:00:00.000Z', kind: 'local' },
];

const savedByEarlierBuild = {
  schemaVersion: 1,
  recentBrains: RECENTS,
  recentProjects: RECENTS,
  lastOpenedProject: EARLIER,
  projectSessions: { [EARLIER]: SESSION, [LOCAL]: SESSION },
  projectWindowBounds: { [EARLIER]: BOUNDS },
  noteWindowBounds: { [EARLIER]: BOUNDS },
  terminalDockStates: { [EARLIER]: DOCK },
  pendingWindowRestore: [
    { kind: 'cloud', projectUrl: EARLIER },
    { kind: 'doc', projectPath: EARLIER, docName: 'intro' },
    { kind: 'project', projectPath: LOCAL },
  ],
  cloudFolders: [BINDING],
  cloudAttachmentFolders: { [EARLIER]: 'attachments' },
  cloudAssetDrops: { [EARLIER]: { 'shot.png': DROP } },
  cloudAssetHandoffs: { [EARLIER]: [HANDOFF] },
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Cloud brain addresses in saved desktop state', () => {
  test('state an earlier build saved under /projects/ loads its kept records under /brains/, and saves back under /brains/ only', () => {
    expect(parseCloudBrainUrl(EARLIER)?.projectUrl).toBe(BRAIN);
    const state = parseAppState(JSON.parse(JSON.stringify(savedByEarlierBuild)));
    if (state === null) throw new Error('saved state did not load');

    expect(state.cloudFolders).toEqual([{ ...BINDING, projectUrl: BRAIN }]);
    expect(state.cloudAttachmentFolders).toEqual({ [BRAIN]: 'attachments' });
    expect(state.cloudAssetDrops).toEqual({ [BRAIN]: { 'shot.png': DROP } });
    expect(state.cloudAssetHandoffs).toEqual({ [BRAIN]: [HANDOFF] });

    const dir = mkdtempSync(join(tmpdir(), 'ok-state-brains-'));
    dirs.push(dir);
    expect(saveAppStateToDir(dir, state)).toBe(true);
    const written = readFileSync(join(dir, 'state.json'), 'utf8');
    expect(written).not.toContain('/projects/');
    expect(parseAppState(JSON.parse(written))).toEqual(state);
  });

  test('persisted state with legacy storage: sqlite entries prunes them while keeping valid folder and cloud recentBrains', () => {
    const validRecentBrains = [
      {
        brain: { host: 'device', brainId: BRAIN_ID },
        name: 'notes',
        openedAt: '2026-11-02T00:00:00.000Z',
      },
      {
        brain: { host: 'cloud', server: 'https://cloud.example.com', brainId: BRAIN_ID },
        name: 'Handbook',
        openedAt: '2026-11-03T00:00:00.000Z',
      },
    ];
    const legacy = {
      schemaVersion: 1,
      recentBrains: [
        {
          brain: { host: 'sqlite', name: 'scratch' },
          name: 'scratch',
          openedAt: '2026-11-01T00:00:00.000Z',
          storage: 'sqlite',
        },
        ...validRecentBrains,
      ],
      recentProjects: [
        {
          path: '/Users/me/.openknowledge-cloud/brains/scratch',
          name: 'scratch',
          lastOpenedAt: '2026-11-01T00:00:00.000Z',
          kind: 'local',
          storage: 'sqlite',
        },
      ],
      lastOpenedProject: '/Users/me/.openknowledge-cloud/brains/scratch',
    };
    const state = parseAppState(legacy);
    expect(state).not.toBeNull();
    expect(state?.recentBrains).toEqual(validRecentBrains);
    expect(state?.recentProjects).toEqual([]);
    expect(state?.lastOpenedProject).toBeNull();
  });
});

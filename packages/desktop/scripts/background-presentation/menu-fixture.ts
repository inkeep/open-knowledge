import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  buildMenuModel,
  type HostDownFacts,
  type HostSafetyDiagnostic,
  hostDown,
  hostDownMode,
  MENU_STATE_NAMES,
  type MenuAction,
  type MenuAgent,
  type MenuAttention,
  type MenuFolderSync,
  type MenuLayout,
  type MenuModel,
  type MenuState,
  menuAccessibilityLabel,
  menuBarReply,
  menuFolderSync,
  menuGlyph,
  menuLayout,
  menuView,
  writeHostSafetyDiagnostic,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { trayMenuTemplate } from '../../src/main/background/tray/menu-template.ts';
import { HOST_DOWN_MODES, HOST_DOWN_TRUTH_TABLE } from './swift-source.ts';

export const MENU_FIXTURE_PATH = 'menubar/Tests/Fixtures/core-menu.json';

const PRODUCT = 'OpenKnowledge Cloud';
const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
const HOME = '/Users/me';
const LOG_PATH = `${HOME}/.openknowledge-cloud/logs/background-host.log`;
const CLOUD_ORIGIN = 'https://app.openknowledge.example';
const CLOUD_MCP_URL = `${CLOUD_ORIGIN}/mcp`;
const MINUTE = 60_000;

const agent = (overrides: Partial<MenuAgent> & Pick<MenuAgent, 'id' | 'name'>): MenuAgent => ({
  clientName: null,
  lastSeen: NOW,
  cwd: null,
  pid: null,
  inApp: false,
  chatState: null,
  threadId: null,
  projectSelector: null,
  projectId: null,
  ...overrides,
});

type LocalBrain = Parameters<typeof buildMenuModel>[0]['local'][number];

const localBrain = (name: string, serving: LocalBrain['serving']): LocalBrain => ({
  id: name,
  name,
  path: `${HOME}/${name}`,
  serving,
  selector: `${HOME}/${name}`,
});

interface Scene {
  readonly agents: readonly MenuAgent[];
  readonly local: readonly LocalBrain[];
  readonly openProjects: readonly string[];
  readonly reach?: 'online' | 'offline' | 'signed-out';
  readonly mcp?: NonNullable<MenuModel['mcp']>['state'];
  readonly kb?: MenuFolderSync;
  readonly design?: MenuFolderSync;
  readonly attention?: MenuAttention;
}

const synced = (overrides: Partial<MenuFolderSync> = {}): MenuFolderSync => ({
  phase: 'up-to-date',
  pending: 0,
  lastSyncedAt: NOW - 3 * MINUTE,
  pauseReason: null,
  ...overrides,
});

const DISK_FULL = synced({
  phase: 'paused',
  pending: 2,
  lastSyncedAt: null,
  pauseReason: 'disk-full',
});

const NOT_REGISTERED = { since: NOW, detail: { cause: 'folder-sync-unregistered' } };
const REFUSED_BY_CLOUD = { since: NOW, detail: { cause: 'folder-sync-forbidden' } };

const heldBeforeRegistering = (causes: readonly (typeof NOT_REGISTERED)[]): MenuFolderSync =>
  menuFolderSync({
    stuck: [],
    phase: 'paused',
    pending: 0,
    pauseReason: null,
    lastSyncedAt: null,
    safety: {
      bindingId: 'b-kb-binding',
      generation: 1,
      phase: 'paused',
      rescanRequired: false,
      holds: [
        {
          kind: 'access-unavailable',
          since: NOW,
          detail: causes[0]?.detail ?? {},
          causes,
        },
      ],
    },
  });

const REGISTERING_CHANGES = menuFolderSync({
  stuck: [],
  phase: 'paused',
  pending: 0,
  pauseReason: null,
  lastSyncedAt: null,
  safety: {
    bindingId: 'b-kb-binding',
    generation: 1,
    phase: 'paused',
    rescanRequired: false,
    holds: [
      {
        kind: 'outcome-checking',
        since: NOW,
        detail: { pending: 0, registrations: 1, cause: 'batch-registration' },
        causes: [
          { since: NOW, detail: { pending: 0, registrations: 1, cause: 'batch-registration' } },
        ],
      },
    ],
  },
});

const BUSY: Scene = {
  agents: [
    agent({
      id: 'claude',
      name: 'Claude',
      clientName: 'claude-code',
      lastSeen: NOW - 10_000,
      cwd: `${HOME}/notes`,
      pid: 4242,
      projectSelector: `${HOME}/notes`,
    }),
    agent({
      id: 'chat',
      name: 'Plan the Q3 launch',
      clientName: 'claude-code',
      lastSeen: NOW - 20_000,
      inApp: true,
      chatState: 'working',
      threadId: 't1',
      projectId: 'b-kb',
    }),
    agent({
      id: 'codex',
      name: 'Codex',
      clientName: 'codex-mcp-client',
      lastSeen: NOW - 4 * MINUTE,
      cwd: `${HOME}/elsewhere`,
      pid: 4343,
    }),
  ],
  local: [
    localBrain('notes', 'running'),
    localBrain('research', 'idle'),
    localBrain('drafts', 'crashed'),
  ],
  openProjects: ['kb', 'notes'],
};

const QUIET: Scene = {
  agents: [],
  local: [
    localBrain('notes', 'running'),
    localBrain('research', 'idle'),
    localBrain('R&D', 'idle'),
  ],
  openProjects: [],
};

const HEALTHY: Scene = {
  agents: BUSY.agents,
  local: [localBrain('notes', 'running'), localBrain('research', 'idle')],
  openProjects: ['notes', 'kb', 'specs'],
  design: synced({ lastSyncedAt: null }),
};

const RUNNING_SCENES: readonly (readonly [string, Scene])[] = [
  ['up-to-date', HEALTHY],
  ['back-online', { ...HEALTHY, attention: { tone: 'green' } }],
  [
    'git-other-branch',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['branch-mismatch'],
        gitPause: { kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'feat/redesign' },
      }),
    },
  ],
  [
    'git-branch-deleted',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['branch-selection-required'],
        gitPause: { kind: 'ref_missing', lockedBranch: 'main', checkedOutBranch: 'feat/redesign' },
      }),
    },
  ],
  [
    'git-no-branch',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['git-unverified'],
        gitPause: { kind: 'detached', lockedBranch: 'main', checkedOutBranch: null },
      }),
    },
  ],
  [
    'git-operation-running',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['git-unverified'],
        gitPause: { kind: 'busy', lockedBranch: 'main', checkedOutBranch: 'main' },
      }),
    },
  ],
  [
    'git-submodule',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['submodule-unsupported'],
        gitPause: { kind: 'submodule', lockedBranch: 'main', checkedOutBranch: 'main' },
      }),
    },
  ],
  [
    'git-data-removed',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['git-unverified'],
        gitPause: { kind: 'git_removed', lockedBranch: 'main', checkedOutBranch: null },
      }),
    },
  ],
  [
    'mixed-offline-and-git-pause',
    {
      ...HEALTHY,
      reach: 'offline',
      kb: synced({
        phase: 'paused',
        holds: ['branch-mismatch'],
        gitPause: { kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'feat/redesign' },
      }),
      design: synced({ phase: 'offline', pending: 2 }),
    },
  ],
  [
    'mixed-two-brains-and-a-chat',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'paused',
        holds: ['branch-mismatch'],
        gitPause: { kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'feat/redesign' },
      }),
      design: synced({ phase: 'paused', pauseReason: 'folder-missing' }),
      agents: HEALTHY.agents.map((agent) =>
        agent.inApp ? { ...agent, chatState: 'needs-you' as const } : agent,
      ),
    },
  ],
  [
    'mixed-more-than-three',
    {
      ...HEALTHY,
      reach: 'signed-out',
      mcp: 'port-in-use',
      kb: synced({ phase: 'paused', pauseReason: 'crashed', stopped: true }),
      design: DISK_FULL,
      agents: HEALTHY.agents.map((agent) =>
        agent.inApp ? { ...agent, chatState: 'needs-you' as const } : agent,
      ),
    },
  ],
  [
    'chat-needs-you',
    {
      ...HEALTHY,
      agents: HEALTHY.agents.map((agent) =>
        agent.inApp ? { ...agent, chatState: 'needs-you' as const } : agent,
      ),
    },
  ],
  [
    'sync-stopped',
    { ...HEALTHY, kb: synced({ phase: 'paused', pauseReason: 'crashed', stopped: true }) },
  ],
  [
    'folder-missing',
    { ...HEALTHY, kb: synced({ phase: 'paused', pauseReason: 'folder-missing' }) },
  ],
  ['disk-full', { ...HEALTHY, design: DISK_FULL }],
  [
    'storage-full',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'needs-attention',
        stuck: [{ relPath: 'notes/plan.md', reason: 'project-storage-full', limitBytes: null }],
      }),
    },
  ],
  ['syncing', { ...HEALTHY, kb: synced({ phase: 'syncing', pending: 12 }) }],
  ['offline', { ...HEALTHY, reach: 'offline', design: synced({ phase: 'offline', pending: 2 }) }],
  ['signed-out', { ...HEALTHY, reach: 'signed-out' }],
  [
    'signed-out-offline',
    {
      ...HEALTHY,
      reach: 'signed-out',
      kb: synced({ phase: 'offline' }),
      design: synced({ phase: 'offline', pending: 2 }),
    },
  ],
  ['port-in-use', { ...HEALTHY, mcp: 'port-in-use' }],
  ['folder-connecting', { ...HEALTHY, kb: heldBeforeRegistering([NOT_REGISTERED]) }],
  ['folder-registering-changes', { ...HEALTHY, kb: REGISTERING_CHANGES }],
  ['folder-refused', { ...HEALTHY, kb: heldBeforeRegistering([NOT_REGISTERED, REFUSED_BY_CLOUD]) }],
  [
    'not-synced-files',
    {
      ...HEALTHY,
      kb: synced({
        phase: 'needs-attention',
        stuck: [
          { relPath: 'media/huge.mov', reason: 'too-large', limitBytes: 5 * 1024 ** 3 },
          { relPath: 'docs/AGENTS.md', reason: 'symlink', limitBytes: null },
          { relPath: '.envrc', reason: 'secret-floor', limitBytes: null },
          { relPath: 'notes/later.txt', reason: null, limitBytes: null },
        ],
      }),
    },
  ],
];

const CLOUD_BRAINS = [
  { id: 'kb', name: 'Team KB', backendId: 'b-kb', selector: 'b-kb' },
  { id: 'design', name: 'Design', backendId: 'b-design', selector: 'b-design' },
  { id: 'specs', name: 'Specs', backendId: 'b-specs', selector: 'b-specs' },
];

function model(scene: Scene): MenuModel {
  const reach = scene.reach ?? 'online';
  const built = buildMenuModel({
    product: PRODUCT,
    mcp: {
      state: scene.mcp ?? 'ready',
      localUrl: 'http://127.0.0.1:24819/mcp',
      port: 24819,
      connections: 2,
    },
    cloudMcpUrl: CLOUD_MCP_URL,
    activity: { agents: () => [...scene.agents], lastTouched: () => null },
    local: scene.local,
    cloud: {
      reach,
      origin: CLOUD_ORIGIN,
      projects: reach === 'signed-out' ? [] : CLOUD_BRAINS,
    },
    folders: new Map([
      ['b-kb', { folder: `${HOME}/kb`, sync: scene.kb ?? synced() }],
      ['b-design', { folder: `${HOME}/design`, sync: scene.design ?? DISK_FULL }],
    ]),
    openProjects: scene.openProjects,
  });
  return scene.attention === undefined ? built : { ...built, attention: scene.attention };
}

function hostReply(scene: Scene) {
  const view = menuView(model(scene), {
    home: HOME,
    now: NOW,
    platform: 'darwin',
    scheme: DESKTOP_PRODUCTS.cloud.protocolScheme,
  });
  const layout = menuLayout(
    { kind: 'running', view },
    {
      product: view.product,
      platform: 'darwin',
      logPath: LOG_PATH,
      now: NOW,
    },
  );
  return { view, layout };
}

const RECENCY_AGES = [
  -5_000,
  0,
  MINUTE - 1,
  MINUTE,
  60 * MINUTE - 1,
  60 * MINUTE,
  24 * 60 * MINUTE - 1,
  24 * 60 * MINUTE,
  3 * 24 * 60 * MINUTE,
];

function recency() {
  const agents = RECENCY_AGES.map((age) =>
    agent({ id: `age-${age}`, name: `age ${age}`, lastSeen: NOW - age, inApp: true }),
  );
  return hostReply({ ...BUSY, agents }).layout.submenus.agents.map((entry) => ({
    lastSeen: entry.lastSeen,
    seen: entry.seen,
  }));
}

const darwinDown = (mode: (typeof HOST_DOWN_MODES)[number]) =>
  menuLayout(
    { kind: 'down', mode },
    { product: PRODUCT, platform: 'darwin', logPath: LOG_PATH, now: NOW },
  );

function hostDownParity(facts: HostDownFacts) {
  const layout = menuLayout(hostDown(facts), {
    product: PRODUCT,
    platform: 'darwin',
    logPath: LOG_PATH,
    now: NOW,
  });
  return { ...parity(hostDownMode(facts), layout), ...facts };
}

export type TrayFixtureItem =
  | { readonly separator: true }
  | {
      readonly label: string;
      readonly icon: string | null;
      readonly tone: string | null;
      readonly enabled: boolean;
      readonly action: MenuAction | null;
      readonly submenu: readonly TrayFixtureItem[] | null;
    };

export function trayFixture(layout: MenuLayout): TrayFixtureItem[] {
  const performed: MenuAction[] = [];
  const render = (items: readonly MenuItemConstructorOptions[]): TrayFixtureItem[] =>
    items.map((item) => {
      if (item.type === 'separator') return { separator: true };
      const clicks = performed.length;
      item.click?.(undefined as never, undefined, undefined as never);
      return {
        label: item.label ?? '',
        icon: typeof item.icon === 'string' ? (item.icon.split('|')[0] ?? null) : null,
        tone: typeof item.icon === 'string' ? item.icon.split('|')[1] || null : null,
        enabled: item.enabled !== false,
        action: performed[clicks] ?? null,
        submenu: Array.isArray(item.submenu) ? render(item.submenu) : null,
      };
    });
  return render(
    trayMenuTemplate(
      layout,
      (action) => performed.push(action),
      (icon, tone) => `${icon}|${tone ?? ''}`,
    ),
  );
}

const parity = (name: string, layout: MenuLayout) => ({
  name,
  state: layout.state,
  layout,
  tray: trayFixture(layout),
});

function runningParity(name: string, scene: Scene) {
  const { layout, view } = hostReply(scene);
  return { ...parity(name, layout), view };
}

function safetyDiagnostics() {
  const home = mkdtempSync(join(tmpdir(), 'ok-safety-contract-'));
  try {
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    for (const cause of ['owner-unverified', 'unsupported-control-protocol'] as const) {
      const diagnostic = {
        observer: 'menu-bar',
        pid: 12345,
        state: 'unverified',
        phase: 'owner-verification',
        cause,
      } satisfies HostSafetyDiagnostic;
      if (!writeHostSafetyDiagnostic(paths, diagnostic))
        throw new Error('Could not generate the native diagnostic contract');
    }
    return readFileSync(paths.logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const { time: _time, ...record } = JSON.parse(line);
        return record;
      });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export function renderMenuFixture(): string {
  const busy = hostReply(BUSY);
  const reply = menuBarReply(busy.view, busy.layout);
  const fixture = {
    product: PRODUCT,
    now: NOW,
    reply,
    userHomeDirName: DESKTOP_PRODUCTS.cloud.userHomeDirName,
    parity: [
      runningParity('open-windows-and-agents', BUSY),
      runningParity('no-windows-no-agents', QUIET),
      ...RUNNING_SCENES.map(([name, scene]) => runningParity(name, scene)),
    ],
    hostDownParity: HOST_DOWN_TRUTH_TABLE.map(({ mode: _mode, ...facts }) => hostDownParity(facts)),
    hostDownModes: HOST_DOWN_TRUTH_TABLE,
    hostDown: HOST_DOWN_MODES.map((mode) => ({ mode, items: darwinDown(mode).items })),
    states: (Object.keys(MENU_STATE_NAMES) as MenuState[]).map((state) => ({
      state,
      glyph: menuGlyph(state),
      accessibilityLabel: menuAccessibilityLabel(state, PRODUCT),
    })),
    recency: recency(),
    safetyDiagnostics: safetyDiagnostics(),
  };
  return `${JSON.stringify(fixture, null, 2).replace(STRING_ARRAY, inlineStrings)}\n`;
}

const STRING_ARRAY = /^( *)("[^"\n]+": )\[\n((?: *"[^"\n]*",?\n)+) *\]/gm;

function inlineStrings(whole: string, indent: string, key: string, body: string): string {
  const line = `${indent}${key}[${body
    .split('\n')
    .map((entry) => entry.trim().replace(/,$/, ''))
    .filter((entry) => entry !== '')
    .join(', ')}]`;
  return line.length <= 99 ? line : whole;
}

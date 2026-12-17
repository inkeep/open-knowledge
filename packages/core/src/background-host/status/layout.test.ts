import { describe, expect, test } from 'vitest';
import { type MenuAttention, menuSignal } from './attention.ts';
import {
  type HostDownFacts,
  type HostDownMode,
  hostDownMode,
  type MenuHost,
  type MenuIcon,
  type MenuItem,
  type MenuLayout,
  type MenuLayoutOptions,
  type MenuState,
  menuAccessibilityLabel,
  menuGlyph,
  menuLayout,
  menuPlatform,
} from './layout.ts';
import { buildMenuModel, type MenuModel } from './model.ts';
import { menuView } from './view.ts';

const now = 10 * 24 * 60 * 60_000;
const PRODUCT = 'OpenKnowledge Cloud';

const options = (overrides: Partial<MenuLayoutOptions> = {}): MenuLayoutOptions => ({
  product: PRODUCT,
  platform: 'darwin',
  logPath: '/Users/me/.openknowledge-cloud/logs/background-host.log',
  now,
  ...overrides,
});

const agent = (name: string, lastSeen: number) => ({
  id: name,
  name,
  clientName: null,
  lastSeen,
  cwd: '/Users/me/code',
  pid: 42,
  inApp: false,
  chatState: null,
  threadId: null,
  projectSelector: null,
  projectId: null,
  project: null,
  projectName: null,
});

const chat = (
  name: string,
  lastSeen: number,
  threadId: string | null = 't1',
  chatState: 'working' | 'needs-you' | 'ready' = 'working',
) => ({
  ...agent(name, lastSeen),
  chatState,
  id: `chat:${name}`,
  cwd: null,
  pid: null,
  inApp: true,
  threadId,
  project: 'https://app.example/projects/Team KB',
  projectName: 'Team KB',
});

const local = (name: string, serving: MenuModel['local'][number]['serving'] = 'idle') => ({
  id: `local-${name}`,
  name,
  path: `/Users/me/${name}`,
  serving,
  lastTouched: null,
});

type Sync = NonNullable<MenuModel['cloud']['projects'][number]['sync']>;

const upToDate: Sync = { phase: 'up-to-date', pending: 0, lastSyncedAt: null, pauseReason: null };

const cloud = (name: string, sync: Sync | null = null) => ({
  id: `cloud-${name}`,
  name,
  url: `https://app.example/projects/${name}`,
  folder: sync === null ? null : `/Users/me/${name}`,
  sync,
  lastTouched: null,
});

const QUIET: MenuAttention = { tone: 'none' };

const model = (overrides: Partial<MenuModel> = {}): MenuModel => {
  const brains = [cloud('Team KB', upToDate), cloud('Specs')];
  const base = {
    product: PRODUCT,
    mcp: { state: 'ready' as const, localUrl: 'http://127.0.0.1:24819/mcp', port: 24819 },
    agents: [agent('Codex', now - 60_000), chat('OpenKnowledge chat', now - 20_000)],
    local: [local('notes', 'running'), local('research')],
    cloud: { reach: 'online' as const, projects: brains },
    attention: QUIET,
    ...overrides,
  };
  return {
    ...base,
    folders:
      overrides.folders ??
      base.cloud.projects.flatMap((brain) =>
        brain.folder === null ? [] : [{ ...brain, folder: brain.folder, lastTouched: null }],
      ),
  };
};

const running = (built: MenuModel, platform = 'darwin'): MenuHost => ({
  kind: 'running',
  view: menuView(built, { home: '/Users/me', now, platform, scheme: 'openknowledge-cloud' }),
});

const label = (entry: MenuItem): string => {
  if (entry.kind === 'separator') return '---';
  if (entry.kind === 'heading') return `# ${entry.label}`;
  if (entry.kind === 'project') return `${entry.name} | ${entry.status}`;
  if (entry.kind === 'agent') return `${entry.name} | ${entry.project} | ${entry.seen}`;
  return entry.label;
};

const labels = (layout: MenuLayout) => layout.items.map(label);

const APP_ITEMS = ['---', `Open ${PRODUCT}`, 'Settings…', '---', `Quit ${PRODUCT}`];

const ALL_BRAINS = ['---', '# Brains'];

const CHATS = ['---', '# Chats', 'OpenKnowledge chat | Team KB | '];

type MenuNeed = Extract<MenuAttention, { tone: 'red' }>['needs'][number];

const need = (kind: MenuNeed['kind'], folder = false): MenuNeed => ({
  kind,
  folder: folder ? { id: 'cloud-Team KB', name: 'Team KB' } : null,
});

const red = (kind: MenuNeed['kind'], folder = false, offline = false): MenuAttention => ({
  tone: 'red',
  needs: [need(kind, folder)],
  offline,
});

describe('the menu speaks only when the person has to act', () => {
  test('all good is the header, the lists and the app items, with no status line and no dot', () => {
    const layout = menuLayout(running(model()), options());
    expect(labels(layout)).toEqual([PRODUCT, ...ALL_BRAINS, ...CHATS, ...APP_ITEMS]);
    expect(layout.items.some((entry) => entry.kind === 'status')).toBe(false);
    expect(layout).toMatchObject({ state: 'quiet', glyph: 'none', need: null });
    expect(layout.accessibilityLabel).toBe(PRODUCT);
  });

  test('offline shows the gray dot and one muted Offline row that says edits are kept, and offers no button', () => {
    const layout = menuLayout(running(model({ attention: { tone: 'gray' } })), options());
    expect(labels(layout).slice(0, 3)).toEqual([PRODUCT, 'Offline', '---']);
    expect(layout.items[1]).toMatchObject({
      kind: 'status',
      icon: 'offline',
      tone: 'muted',
      toolTip: 'Edits are saved and will sync later.',
    });
    expect(layout).toMatchObject({ state: 'offline', glyph: 'gray' });
    expect(layout.accessibilityLabel).toBe(`${PRODUCT}, offline`);
    expect(
      layout.items.filter((entry) => entry.kind === 'action' && entry.action !== null),
    ).toHaveLength(3);
  });

  test('offline while signed out promises no sync', () => {
    const layout = menuLayout(
      running(
        model({
          attention: { tone: 'gray' },
          cloud: { reach: 'offline', signedOut: true, projects: [] },
        }),
      ),
      options(),
    );
    expect(labels(layout).slice(0, 3)).toEqual([PRODUCT, 'Offline', '---']);
    expect(layout.items[1]).not.toHaveProperty('toolTip');
  });

  test('back online shows the green dot and nothing extra in the menu', () => {
    const layout = menuLayout(running(model({ attention: { tone: 'green' } })), options());
    expect(labels(layout)).toEqual([PRODUCT, ...ALL_BRAINS, ...CHATS, ...APP_ITEMS]);
    expect(layout).toMatchObject({ state: 'back-online', glyph: 'green' });
    expect(layout.accessibilityLabel).toBe(`${PRODUCT}, back online`);
  });

  test.each([
    ['sign-in', false, ['Sign In…', 'Signed out of Cloud', ''], 'sign-in', { kind: 'sign-in' }],
    [
      'folder-missing',
      true,
      ['Team KB', 'Folder missing', ''],
      'folder-search',
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
      },
    ],
    [
      'sync-state-outdated',
      true,
      ['Team KB', 'Needs a fresh copy', ''],
      'folder-pause',
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
      },
    ],
    [
      'sync-state-damaged',
      true,
      ['Team KB', 'Sync records damaged', ''],
      'folder-pause',
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
      },
    ],
    [
      'disk-full',
      true,
      ['Disk Full', 'Sync paused', ''],
      'disk',
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
      },
    ],
    [
      'storage-full',
      true,
      ['Team KB', 'Cloud storage full', ''],
      'cloud',
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
      },
    ],
    [
      'port-in-use',
      false,
      ['MCP Port in Use', 'Another app is using it', ''],
      'plug',
      { kind: 'open-settings', section: 'agent-connections' },
    ],
    [
      'host-too-old',
      false,
      [`Update ${PRODUCT}`, 'Needed to keep syncing', ''],
      'app',
      { kind: 'open-settings', section: 'about' },
    ],
  ] as const)(
    '%s shows the red dot and one Problems row that names it and opens its fix',
    (kind, folder, [name, note, status], icon, action) => {
      const layout = menuLayout(running(model({ attention: red(kind, folder) })), options());
      expect(labels(layout).slice(0, 3)).toEqual([PRODUCT, '---', '# Problems']);
      expect(labels(layout)[4]).toBe('---');
      expect(layout.items[3]).toEqual({
        kind: 'project',
        icon,
        tone: 'warning',
        name,
        note,
        status,
        problem: true,
        enabled: true,
        action,
      });
      expect(layout).toMatchObject({ state: 'needs-you', glyph: 'red', need: kind });
      expect(layout.accessibilityLabel).toMatch(new RegExp(`^${PRODUCT}, needs you: `));
    },
  );

  test('VoiceOver hears which need it is, and how many more there are', () => {
    expect(menuAccessibilityLabel('needs-you', PRODUCT, 'sign-in')).toBe(
      `${PRODUCT}, needs you: sign in`,
    );
    expect(menuAccessibilityLabel('needs-you', PRODUCT, 'sign-in', 2)).toBe(
      `${PRODUCT}, needs you: sign in, and 2 more`,
    );
  });

  test('every need gets one row, up to three, then one row opens the rest in the app', () => {
    const needs: [MenuNeed, ...MenuNeed[]] = [
      need('sign-in'),
      need('folder-missing', true),
      need('disk-full', true),
      need('port-in-use'),
      need('host-too-old'),
    ];
    const layout = menuLayout(
      running(model({ attention: { tone: 'red', needs, offline: false } })),
      options(),
    );
    expect(labels(layout).slice(0, 8)).toEqual([
      PRODUCT,
      '---',
      '# Problems',
      'Sign In… | ',
      'Team KB | ',
      'Disk Full | ',
      '2 more…',
      '---',
    ]);
    expect(layout.items[6]).toMatchObject({ kind: 'action', action: { kind: 'open-app' } });
    expect(layout).toMatchObject({ state: 'needs-you', glyph: 'red', need: 'sign-in' });
    expect(layout.accessibilityLabel).toBe(`${PRODUCT}, needs you: sign in, and 4 more`);
    const four = menuLayout(
      running(
        model({
          attention: { tone: 'red', needs: [needs[0], ...needs.slice(1, 4)], offline: false },
        }),
      ),
      options(),
    );
    expect(labels(four)[6]).toBe('1 more…');
  });

  test('a need raised while offline keeps the Offline row above the problems', () => {
    const layout = menuLayout(
      running(model({ attention: red('disk-full', true, true) })),
      options(),
    );
    expect(labels(layout).slice(0, 5)).toEqual([
      PRODUCT,
      'Offline',
      '---',
      '# Problems',
      'Disk Full | ',
    ]);
    expect(layout.items[1]).toMatchObject({
      kind: 'status',
      icon: 'offline',
      toolTip: 'Edits are saved and will sync later.',
    });
    expect(layout).toMatchObject({ state: 'needs-you', glyph: 'red', need: 'disk-full' });
  });

  test('a stopped folder sync offers to report the problem', () => {
    const layout = menuLayout(running(model({ attention: red('sync-stopped', true) })), options());
    expect(layout.items[3]).toMatchObject({
      kind: 'project',
      icon: 'warning',
      name: 'Team KB',
      note: 'Folder sync stopped',
      status: '',
      action: { kind: 'report-problem' },
    });
  });

  test.each([
    [{ kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'draft' }, 'On draft'],
    [{ kind: 'git_removed', lockedBranch: 'main', checkedOutBranch: null }, 'Git removed'],
    [{ kind: 'detached', lockedBranch: 'main', checkedOutBranch: null }, 'Not on a branch'],
  ] as const)(
    'a Git pause names the brain and why, and opens its folder sync: %o',
    (pause, note) => {
      const layout = menuLayout(
        running(
          model({
            attention: {
              tone: 'red',
              needs: [{ ...need('git-paused', true), pause }],
              offline: false,
            },
          }),
        ),
        options(),
      );
      expect(layout.items[3]).toEqual({
        kind: 'project',
        icon: 'folder-pause',
        tone: 'warning',
        name: 'Team KB',
        note,
        status: '',
        problem: true,
        enabled: true,
        action: {
          kind: 'open-link',
          link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&show=folder-sync',
        },
      });
    },
  );

  test('no problem rows, no stuck-file rows and no brain count: a stuck brain reads like any other', () => {
    const stuck: Sync = {
      ...upToDate,
      phase: 'needs-attention',
      stuck: [{ relPath: 'media/huge.mov', reason: 'too-large', limitBytes: 1 }],
    };
    const layout = menuLayout(
      running(
        model({
          cloud: { reach: 'online', projects: [cloud('Team KB', stuck)] },
          openProjects: ['cloud-Team KB'],
        }),
      ),
      options(),
    );
    const shown = labels(layout).join('\n');
    expect(shown).not.toMatch(/huge\.mov|Needs attention|Need Attention|\d+ Brains/);
    expect(layout.items.find((entry) => entry.kind === 'project')).toMatchObject({
      name: 'Team KB',
      status: '',
      icon: 'cloud-sync',
    });
  });
});

describe('when sync and AI tools are down', () => {
  const down = (mode: HostDownMode, platform: MenuLayoutOptions['platform'] = 'darwin') =>
    menuLayout({ kind: 'down', mode }, options({ platform }));

  test.each(['kept-stopping', 'never-started'] as const)(
    '%s says they are stopped, offers Restart and Report a Problem…, and ends with Quit',
    (mode) => {
      const layout = down(mode);
      expect(labels(layout)).toEqual([
        PRODUCT,
        'Sync and AI tools are stopped',
        'Restart',
        'Report a Problem…',
        ...APP_ITEMS,
      ]);
      expect(layout.items.slice(2, 4)).toMatchObject([
        { action: { kind: 'try-again' } },
        { action: { kind: 'report-problem' } },
      ]);
      expect(layout).toMatchObject({ state: 'stopped', glyph: 'red' });
      expect(layout.accessibilityLabel).toBe(
        `${PRODUCT}, needs you: sync and AI tools are stopped`,
      );
    },
  );

  test('starting shows nothing, no dot, and holds Quit back', () => {
    const layout = down('starting');
    expect(labels(layout)).toEqual([PRODUCT, '---', `Open ${PRODUCT}`, 'Settings…']);
    expect(layout).toMatchObject({ state: 'starting', glyph: 'none' });
  });

  test('a newer background process keeps its Update wording, since reopening is its next step', () => {
    expect(labels(down('version-mismatch')).slice(1, 4)).toEqual([
      `Update ${PRODUCT}`,
      'Already updated? Reopen the menu bar to finish.',
      'Reopen Menu Bar',
    ]);
    expect(labels(down('version-mismatch', 'win32'))[3]).toBe('Reopen Tray');
    expect(down('version-mismatch').glyph).toBe('red');
  });

  test('an unverified background process keeps its warning not to force it and Show Log', () => {
    const layout = down('unverified');
    expect(labels(layout).slice(1, 4)).toEqual([
      'Can’t Verify the Running Background Process',
      'Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits.',
      'Show Log',
    ]);
    expect(layout.glyph).toBe('red');
  });

  test('nothing is listed while the background process is down', () => {
    for (const mode of ['starting', 'kept-stopping', 'version-mismatch'] as const)
      expect(
        down(mode).items.some((entry) => entry.kind === 'project' || entry.kind === 'agent'),
      ).toBe(false);
  });
});

describe('chats', () => {
  const agentRows = (layout: MenuLayout) =>
    layout.items.flatMap((entry) => (entry.kind === 'agent' ? [entry] : []));

  test('lists in-app chats only, so agents outside the app are never shown', () => {
    const layout = menuLayout(
      running(
        model({
          agents: [
            agent('Codex', now),
            chat('Plan the launch', now - 5_000),
            agent('Claude Code', now),
            chat('Weekly notes', now - 4 * 60_000, 't2', 'ready'),
          ],
        }),
      ),
      options(),
    );
    expect(agentRows(layout).map((row) => [row.name, row.seen, row.icon])).toEqual([
      ['Plan the launch', '', 'chat'],
      ['Weekly notes', '', 'chat'],
    ]);
    expect(labels(layout)).not.toContain('# Agents');
  });

  test('with no live chat the section is gone, with no line saying so', () => {
    const layout = menuLayout(running(model({ agents: [agent('Codex', now)] })), options());
    expect(labels(layout)).toEqual([PRODUCT, ...ALL_BRAINS, ...APP_ITEMS]);
  });

  test('a chat opens itself, or the app when the host cannot link it', () => {
    const layout = menuLayout(
      running(model({ agents: [chat('Linked', now), chat('Unlinked', now - 1, null)] })),
      options(),
    );
    expect(agentRows(layout).map((row) => row.action)).toEqual([
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB&thread=t1',
      },
      { kind: 'open-app' },
    ]);
  });

  test('past five chats the Chats heading opens a submenu with every chat', () => {
    const chats = Array.from({ length: 7 }, (_, index) => chat(`chat ${index}`, now - index));
    const layout = menuLayout(running(model({ agents: chats })), options());
    expect(agentRows(layout)).toHaveLength(5);
    expect(layout.items).toContainEqual({ kind: 'heading', label: 'Chats', submenu: 'agents' });
    expect(layout.submenus.agents).toHaveLength(7);
    const five = menuLayout(running(model({ agents: chats.slice(0, 5) })), options());
    expect(five.items).toContainEqual({ kind: 'heading', label: 'Chats' });
    expect(five.submenus.agents).toEqual([]);
  });

  test('a chat shows its state by tone alone: working is active, waiting is a warning, idle is plain', () => {
    const layout = menuLayout(
      running(
        model({
          agents: [
            chat('Replying', now, 't1', 'working'),
            chat('Waiting', now - 1, 't2', 'needs-you'),
            chat('Idle', now - 2, 't3', 'ready'),
          ],
        }),
      ),
      options({ now: now + 2 * 60_000 }),
    );
    expect(agentRows(layout).map((row) => [row.name, row.seen, row.tone])).toEqual([
      ['Replying', '', 'active'],
      ['Waiting', '', 'warning'],
      ['Idle', '', null],
    ]);
  });

  test('a chat shows the logo of its agent, and the chat icon for an agent with none', () => {
    const layout = menuLayout(
      running(
        model({
          agents: [
            { ...chat('Claude chat', now), clientName: 'claude-code' },
            { ...chat('Pi chat', now - 1, 't3'), clientName: 'pi-acp' },
            { ...chat('Unknown chat', now - 2, 't2'), clientName: 'no-such-agent' },
            { ...chat('Gemini chat', now - 3, 't4'), clientName: 'gemini-cli' },
            { ...chat('Antigravity chat', now - 4, 't5'), clientName: 'antigravity' },
          ],
        }),
      ),
      options(),
    );
    expect(agentRows(layout).map((row) => row.icon)).toEqual([
      'agent-claude',
      'agent-pi',
      'chat',
      'chat',
      'chat',
    ]);
  });

  test('a chat waiting on the person raises no red need and no problem row', () => {
    const built = model({ agents: [chat('Plan the launch', now, 't1', 'needs-you')] });
    expect(menuSignal(built)).toEqual({ tone: 'none' });
    expect(labels(menuLayout(running(built), options()))).not.toContain('# Problems');
  });
});

describe('open brains', () => {
  const withOpen = (openBrains: readonly string[], overrides: Partial<MenuModel> = {}) =>
    menuLayout(running(model({ openProjects: openBrains, agents: [], ...overrides })), options());

  test('lists the brains with an open window under the Brains heading, which opens every brain', () => {
    const layout = withOpen(['cloud-Team KB', 'local-research', 'local-research']);
    expect(labels(layout)).toEqual([
      PRODUCT,
      '---',
      '# Brains',
      'Team KB | ',
      'research | ',
      ...APP_ITEMS,
    ]);
    expect(layout.items).toContainEqual({ kind: 'heading', label: 'Brains', submenu: 'projects' });
  });

  test('a brain row keeps its note empty and shows its place as a tooltip; a Cloud-only row has none', () => {
    const rows = withOpen(['local-notes', 'cloud-Specs', 'cloud-Team KB']).items.flatMap((entry) =>
      entry.kind === 'project' ? [entry] : [],
    );
    expect(rows.map((row) => [row.name, row.note, row.toolTip])).toEqual([
      ['notes', '', '~/notes'],
      ['Specs', '', undefined],
      ['Team KB', '', '~/Team KB'],
    ]);
  });

  test('each row opens its brain and shows its kind', () => {
    const rows = withOpen(['local-notes', 'cloud-Specs', 'cloud-Team KB']).items.flatMap((entry) =>
      entry.kind === 'project' ? [entry] : [],
    );
    expect(rows.map((row) => [row.name, row.icon, row.action])).toEqual([
      [
        'notes',
        'folder',
        { kind: 'open-link', link: 'openknowledge-cloud://open?brain=%2FUsers%2Fme%2Fnotes' },
      ],
      [
        'Specs',
        'cloud',
        {
          kind: 'open-link',
          link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FSpecs',
        },
      ],
      [
        'Team KB',
        'cloud-sync',
        {
          kind: 'open-link',
          link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.example%2Fprojects%2FTeam%20KB',
        },
      ],
    ]);
  });

  test('a brain row is a warning when a problem names it or it crashed, muted when Cloud-only and unreachable, and plain otherwise', () => {
    const toneOf = (layout: MenuLayout, name: string) =>
      layout.submenus.projects.find((entry) => entry.kind === 'project' && entry.name === name);
    const healthy = withOpen([]);
    expect(
      healthy.submenus.projects.flatMap((entry) =>
        entry.kind === 'project' ? [[entry.name, entry.tone]] : [],
      ),
    ).toEqual([
      ['notes', null],
      ['research', null],
      ['Team KB', null],
      ['Specs', null],
    ]);
    expect(toneOf(withOpen([], { attention: red('disk-full', true) }), 'Team KB')).toMatchObject({
      tone: 'warning',
    });
    expect(toneOf(withOpen([], { local: [local('notes', 'crashed')] }), 'notes')).toMatchObject({
      tone: 'warning',
    });
    expect(
      toneOf(withOpen([], { cloud: { reach: 'offline', projects: [cloud('Specs')] } }), 'Specs'),
    ).toMatchObject({ tone: 'muted', status: '' });
  });

  test('no open window, or only windows the menu does not list, leaves the Brains heading alone', () => {
    for (const openBrains of [[], ['some-other-brain']])
      expect(labels(withOpen(openBrains))).toEqual([PRODUCT, ...ALL_BRAINS, ...APP_ITEMS]);
  });

  test('the Brains submenu lists every brain, here first and then Cloud-only', () => {
    const layout = withOpen([]);
    expect(layout.submenus.projects.map(label)).toEqual([
      '# On This Mac',
      'notes | ',
      'research | ',
      'Team KB | ',
      '---',
      '# Cloud',
      'Specs | ',
    ]);
    expect(
      menuLayout(running(model({ openProjects: [] })), options({ platform: 'win32' })).submenus
        .projects[0],
    ).toEqual({ kind: 'heading', label: 'On This Computer' });
  });

  test('offline, the Brains submenu keeps a Cloud-only brain listed, muted, but it cannot be opened', () => {
    const layout = menuLayout(
      running(
        model({
          cloud: { reach: 'offline', projects: [cloud('Team KB', upToDate), cloud('Specs')] },
          openProjects: [],
        }),
      ),
      options(),
    );
    expect(
      layout.submenus.projects.find((entry) => entry.kind === 'project' && entry.name === 'Specs'),
    ).toMatchObject({ tone: 'muted', enabled: false, action: null });
  });

  test('with no brains at all there is no Brains section', () => {
    const layout = menuLayout(
      running(model({ local: [], cloud: { reach: 'online', projects: [] }, agents: [] })),
      options(),
    );
    expect(labels(layout)).toEqual([PRODUCT, ...APP_ITEMS]);
  });

  test('sits under the status line when there is one', () => {
    expect(labels(withOpen(['local-notes'], { attention: { tone: 'gray' } })).slice(0, 4)).toEqual([
      PRODUCT,
      'Offline',
      '---',
      '# Brains',
    ]);
  });
});

describe('menu items', () => {
  const hosts: MenuHost[] = [
    running(model()),
    running(model({ attention: { tone: 'gray' } })),
    running(model({ attention: red('sign-in') })),
    ...(
      ['starting', 'kept-stopping', 'never-started', 'version-mismatch', 'unverified'] as const
    ).map((mode) => ({ kind: 'down' as const, mode })),
  ];

  test('carry no key equivalent, and every detail and header line is disabled', () => {
    for (const host of hosts)
      for (const entry of menuLayout(host, options()).items) {
        if (entry.kind === 'separator' || entry.kind === 'heading') continue;
        expect(Object.keys(entry).join(' ')).not.toMatch(/accelerator|key/i);
        if (entry.kind === 'detail' || entry.kind === 'header' || entry.kind === 'status')
          expect(entry).toMatchObject({ enabled: false, action: null });
      }
  });

  test('Quit is the last row whenever this client can end what is running, on every platform', () => {
    for (const host of hosts) {
      const offered =
        host.kind === 'running' ||
        (host.mode !== 'version-mismatch' &&
          host.mode !== 'unverified' &&
          host.mode !== 'starting');
      for (const platform of ['darwin', 'win32', 'linux'] as const) {
        const items = menuLayout(host, options({ platform })).items;
        const quits = items.filter(
          (entry) => entry.kind === 'action' && entry.action?.kind === 'quit',
        );
        expect(quits).toEqual(offered ? [items.at(-1)] : []);
      }
    }
  });

  test('actions carry their own icon and the product header has none', () => {
    const iconOf = (layout: MenuLayout, name: string): MenuIcon | null => {
      const found = layout.items.find(
        (entry) => entry.kind !== 'separator' && label(entry) === name,
      );
      if (found === undefined || found.kind === 'separator' || found.kind === 'heading')
        throw new Error(`no row named ${name}`);
      return found.icon;
    };
    const stopped = menuLayout({ kind: 'down', mode: 'kept-stopping' }, options());
    expect(iconOf(stopped, PRODUCT)).toBeNull();
    expect(iconOf(stopped, 'Restart')).toBe('start');
    expect(iconOf(stopped, 'Report a Problem…')).toBe('warning');
    expect(iconOf(stopped, `Open ${PRODUCT}`)).toBe('app');
    expect(iconOf(stopped, 'Settings…')).toBe('settings');
    expect(
      iconOf(menuLayout(running(model({ attention: red('sign-in') })), options()), 'Sign In… | '),
    ).toBe('sign-in');
  });
});

describe('state, dot and accessible label', () => {
  test('every state maps to one of the four status tones', () => {
    const expected: Record<MenuState, ReturnType<typeof menuGlyph>> = {
      quiet: 'none',
      offline: 'gray',
      'back-online': 'green',
      'needs-you': 'red',
      starting: 'none',
      stopped: 'red',
      'version-mismatch': 'red',
      unverified: 'red',
    };
    for (const [state, glyph] of Object.entries(expected))
      expect({ state, glyph: menuGlyph(state as MenuState) }).toEqual({ state, glyph });
  });

  test('the label is the product alone when nothing is shown', () => {
    expect(menuAccessibilityLabel('quiet', PRODUCT)).toBe(PRODUCT);
    expect(menuAccessibilityLabel('starting', PRODUCT)).toBe(PRODUCT);
  });

  test('platforms other than macOS and Windows render as Linux', () => {
    expect(['darwin', 'win32', 'linux', 'freebsd'].map(menuPlatform)).toEqual([
      'darwin',
      'win32',
      'linux',
      'linux',
    ]);
  });
});

describe('hostDownMode', () => {
  test.each([
    [null, 'none', 'starting'],
    [null, 'version-mismatch', 'version-mismatch'],
    [null, 'unverified', 'unverified'],
    ['kept-stopping', 'none', 'kept-stopping'],
    ['kept-stopping', 'version-mismatch', 'version-mismatch'],
    ['kept-stopping', 'unverified', 'unverified'],
    ['never-started', 'none', 'never-started'],
    ['never-started', 'version-mismatch', 'version-mismatch'],
    ['never-started', 'unverified', 'unverified'],
  ] as const)('launch limit %s with gateway owner %s shows %s', (launchLimit, owner, expected) => {
    const facts: HostDownFacts = { launchLimit, owner };
    expect(hostDownMode(facts)).toBe(expected);
  });
});

test('a model built from the host facts carries the undelayed signal, so a signed-out account reads red', () => {
  const built = buildMenuModel({
    product: PRODUCT,
    activity: { agents: () => [], lastTouched: () => null },
    local: [],
    cloud: { reach: 'signed-out', accountSignedOut: false, origin: null, projects: [] },
    folders: new Map(),
  });
  expect(built.attention).toEqual({
    tone: 'red',
    needs: [{ kind: 'sign-in', folder: null }],
    offline: false,
  });
});

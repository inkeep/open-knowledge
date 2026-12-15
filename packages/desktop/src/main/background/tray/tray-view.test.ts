import {
  buildMenuModel,
  type MenuAgent,
  type MenuLayoutOptions,
  type MenuStuckFile,
  menuLayout,
  menuView,
} from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import {
  parseMenuView,
  trayLinkArgs,
  trayMenuHost,
  trayReportBugLink,
  traySettingsLink,
} from './tray-view.ts';

const now = Date.UTC(2026, 9, 15, 12);

const hostView = (homeChats: readonly MenuAgent[] = []) =>
  menuView(
    buildMenuModel({
      product: 'OpenKnowledge Cloud',
      mcp: { state: 'port-in-use', localUrl: null, port: 24819 },
      cloudMcpUrl: 'https://app.openknowledge.com/mcp',
      activity: {
        agents: () => [
          {
            id: 'a1',
            name: 'Claude Code',
            clientName: null,
            lastSeen: now - 30_000,
            chatState: null,
            cwd: '/home/me/notes',
            pid: 9,
            inApp: false,
            threadId: null,
            projectSelector: '/home/me/notes',
            projectId: null,
          },
          ...homeChats,
        ],
        lastTouched: () => now,
      },
      local: [
        {
          id: 'l1',
          name: 'notes',
          path: '/home/me/notes',
          serving: 'crashed',
          selector: '/home/me/notes',
        },
      ],
      cloud: {
        reach: 'online',
        origin: 'https://app.openknowledge.com',
        projects: [{ id: 'p1', name: 'Team KB', backendId: 'b1', selector: 'team-kb' }],
      },
      folders: new Map([
        [
          'b1',
          {
            folder: '/home/me/kb',
            sync: {
              phase: 'paused',
              pending: 2,
              lastSyncedAt: now - 60_000,
              pauseReason: 'disk-full',
              stuck: [
                { relPath: 'media/huge.mov', reason: 'too-large', limitBytes: 5 * 1024 ** 3 },
                { relPath: 'docs/AGENTS.md', reason: 'symlink', limitBytes: null },
                {
                  relPath: 'photo.png',
                  reason: 'name-clash',
                  limitBytes: null,
                  clashesWith: 'Photo.png',
                },
              ],
            },
          },
        ],
        [
          'b2',
          {
            folder: '/home/me/offline-only',
            sync: { phase: 'up-to-date', pending: 0, lastSyncedAt: now, pauseReason: null },
          },
        ],
      ]),
      openProjects: ['l1'],
    }),
    { home: '/home/me', now, platform: 'linux', scheme: 'openknowledge-cloud' },
  );

const layoutOptions: MenuLayoutOptions = {
  product: 'OpenKnowledge Cloud',
  platform: 'linux',
  logPath: '/home/me/log',
  now,
};

test('a host menu view keeps every field the shared layout reads after the tray parses it, and needs none it does not read', () => {
  const view = hostView([
    {
      id: 'h1',
      name: 'Help me migrate',
      clientName: null,
      lastSeen: now - 5_000,
      chatState: null,
      cwd: null,
      pid: null,
      inApp: true,
      threadId: '0b6f3c1e-8a52-4d7e-9c3b-2f1a4e5d6c7b',
      projectSelector: null,
      projectId: null,
      home: { host: 'device' },
    },
  ]);
  expect(view.agents.find((agent) => agent.inApp)?.place).toBe('This Computer');
  expect(view.folders.length).toBe(2);
  expect(view.agents[0]?.lastSeen).toBe(now - 30_000);
  expect(view.mcp?.port).toBe(24819);
  const {
    product: _product,
    summary: _summary,
    machine: _machine,
    ...read
  } = JSON.parse(JSON.stringify(view)) as typeof view;
  const unread = {
    ...read,
    mcp: { state: read.mcp?.state, port: read.mcp?.port },
    local: read.local.map(({ id, name, detail, status, link, serving }) => ({
      id,
      name,
      detail,
      status,
      link,
      serving,
    })),
    cloud: read.cloud.map(({ id, name, detail, link, bound }) => ({
      id,
      name,
      detail,
      link,
      bound,
    })),
    agents: read.agents.map(({ seen: _seen, id: _id, ...agent }) => agent),
  };
  const parsed = parseMenuView(unread, () => undefined);
  const layout = menuLayout({ kind: 'running', view: parsed }, layoutOptions);
  expect(layout).toEqual(menuLayout({ kind: 'running', view }, layoutOptions));
  expect(layout.items).toContainEqual({ kind: 'heading', label: 'Brains', submenu: 'projects' });
  expect(layout.items).toContainEqual(
    expect.objectContaining({ kind: 'project', name: 'Disk Full', problem: true }),
  );
  expect(JSON.stringify(layout)).not.toContain('huge.mov');
});

test('a host menu view is checked before the tray renders it', () => {
  const view = {
    reach: 'online',
    local: [],
    cloud: [{ id: 'p1', name: 'Notes', detail: '~/notes', link: null }],
    agents: [],
    folders: [],
  };
  const log = () => undefined;
  expect(parseMenuView(view, log)).toEqual({ ...view, attention: { tone: 'none' } });
  const red = {
    tone: 'red',
    needs: [
      { kind: 'cap', folder: { id: 'f', name: 'kb' } },
      {
        kind: 'git-paused',
        folder: { id: 'g', name: 'repo' },
        pause: { kind: 'mismatch', lockedBranch: 'main', checkedOutBranch: 'draft' },
      },
    ],
    offline: true,
  };
  expect(parseMenuView({ ...view, attention: red }, log).attention).toEqual(red);
  expect(() => parseMenuView(null, log)).toThrow();
  expect(() => parseMenuView({ ...view, agents: undefined }, log)).toThrow();
});

const base = {
  reach: 'online',
  local: [],
  cloud: [],
  agents: [],
  folders: [],
};

const sync = { phase: 'up-to-date', pending: 0, lastSyncedAt: null, pauseReason: null };

test.each([{ canKeepAsFile: false }, { canKeepAsFile: true }, {}])(
  'a stuck file keeps its recovery capability %o through host-view parsing',
  (capability) => {
    const file: MenuStuckFile = {
      relPath: 'skills/recovery/notes.md',
      reason: 'page-too-large',
      limitBytes: 524288,
      ...capability,
    };
    const view = {
      ...hostView(),
      folders: [
        {
          id: 'b1',
          name: 'kb',
          folder: '~/kb',
          link: null,
          sync: { ...sync, phase: 'needs-attention', stuck: [file] },
        },
      ],
    };
    const parsed = parseMenuView(JSON.parse(JSON.stringify(view)), () => undefined);
    expect(parsed.folders[0]?.sync?.stuck).toEqual([file]);
  },
);

test.each([
  [
    'reach',
    { ...base, reach: 'orbit' },
    (view: ReturnType<typeof parseMenuView>) => view.reach,
    'unknown',
  ],
  [
    'mcp.state',
    { ...base, mcp: { state: 'busy', port: 24819 } },
    (view: ReturnType<typeof parseMenuView>) => view.mcp?.state,
    'ready',
  ],
  [
    'serving',
    {
      ...base,
      local: [
        {
          id: 'l',
          name: 'n',
          detail: '',
          status: 'Ready',
          link: null,
          serving: 'zooming',
        },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.local[0]?.serving,
    undefined,
  ],
  [
    'sync.phase',
    {
      ...base,
      folders: [
        { id: 'f', name: 'kb', folder: '~/kb', link: null, sync: { ...sync, phase: 'warping' } },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.folders[0]?.sync,
    null,
  ],
  [
    'sync.pauseReason',
    {
      ...base,
      folders: [
        {
          id: 'f',
          name: 'kb',
          folder: '~/kb',
          link: null,
          sync: { ...sync, phase: 'paused', pauseReason: 'moon' },
        },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.folders[0]?.sync?.pauseReason,
    null,
  ],
  [
    'sync.stuck.reason',
    {
      ...base,
      folders: [
        {
          id: 'f',
          name: 'kb',
          folder: '~/kb',
          link: null,
          sync: {
            ...sync,
            phase: 'needs-attention',
            stuck: [
              { relPath: 'notes.txt', reason: 'a-reason-from-a-newer-host', limitBytes: null },
            ],
          },
        },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.folders[0]?.sync?.stuck?.[0]?.reason,
    null,
  ],
  [
    'sync.stuck.stopped',
    {
      ...base,
      folders: [
        {
          id: 'f',
          name: 'kb',
          folder: '~/kb',
          link: null,
          sync: {
            ...sync,
            phase: 'needs-attention',
            stuck: [
              {
                relPath: 'notes.md',
                reason: 'internal',
                limitBytes: null,
                stopped: 'a-stop-from-a-newer-host',
              },
            ],
          },
        },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.folders[0]?.sync?.stuck?.[0]?.stopped,
    undefined,
  ],
  [
    'agents.chatState',
    {
      ...base,
      agents: [
        {
          name: 'Claude Code',
          clientName: null,
          folder: '~/kb',
          pid: null,
          inApp: true,
          link: null,
          lastSeen: 0,
          chatState: 'a-state-from-a-newer-host',
          projectName: null,
        },
      ],
    },
    (view: ReturnType<typeof parseMenuView>) => view.agents[0]?.chatState,
    null,
  ],
  [
    'attention',
    {
      ...base,
      attention: { tone: 'red' },
    },
    (view: ReturnType<typeof parseMenuView>) => view.attention.tone,
    'none',
  ],
] as const)(
  'an unknown %s degrades to its fallback with one log line',
  (field, raw, pick, fallback) => {
    const logged: Record<string, unknown>[] = [];
    const parsed = parseMenuView(raw, (fields) => logged.push(fields));
    expect(pick(parsed)).toBe(fallback);
    expect(logged).toEqual([expect.objectContaining({ field, value: expect.any(String) })]);
  },
);

test('a red view with a need kind from a newer host keeps the needs this tray knows and logs the unknown kind once', () => {
  const logged: Record<string, unknown>[] = [];
  const parsed = parseMenuView(
    {
      ...base,
      attention: {
        tone: 'red',
        needs: [
          { kind: 'a-need-from-a-newer-host', folder: null },
          { kind: 'sign-in', folder: null },
        ],
      },
    },
    (fields) => logged.push(fields),
  );
  expect(parsed.attention).toEqual({
    tone: 'red',
    needs: [{ kind: 'sign-in', folder: null }],
    offline: false,
  });
  expect(logged).toEqual([
    expect.objectContaining({ field: 'attention.need.kind', value: 'a-need-from-a-newer-host' }),
  ]);
});

test('a red view whose only needs are kinds from a newer host shows no problem', () => {
  const logged: Record<string, unknown>[] = [];
  const parsed = parseMenuView(
    {
      ...base,
      attention: { tone: 'red', needs: [{ kind: 'a-need-from-a-newer-host', folder: null }] },
    },
    (fields) => logged.push(fields),
  );
  expect(parsed.attention).toEqual({ tone: 'none' });
  expect(logged.map((entry) => entry.field)).toEqual(['attention.need.kind', 'attention']);
});

test('only an open link, a Settings screen or the bug report in the app scheme reaches the spawned app, with the section the row names', () => {
  const link = 'openknowledge-cloud://open?project=%2Fhome%2Fme%2Fnotes';
  expect(trayLinkArgs(link, 'openknowledge-cloud')).toEqual([link]);
  const settings = traySettingsLink('openknowledge-cloud', 'background-process');
  expect(settings).toBe('openknowledge-cloud://screen?name=settings&section=background-process');
  expect(trayLinkArgs(settings, 'openknowledge-cloud')).toEqual([settings]);
  const agents = traySettingsLink('openknowledge-cloud', 'agent-connections');
  expect(agents).toBe('openknowledge-cloud://screen?name=settings&section=agent-connections');
  expect(trayLinkArgs(agents, 'openknowledge-cloud')).toEqual([agents]);
  const report = trayReportBugLink('openknowledge-cloud');
  expect(report).toBe('openknowledge-cloud://screen?name=report-bug');
  expect(trayLinkArgs(report, 'openknowledge-cloud')).toEqual([report]);
  expect(trayLinkArgs('--inspect=9229', 'openknowledge-cloud')).toBeNull();
  expect(
    trayLinkArgs('openknowledge://open?project=%2Fhome%2Fme', 'openknowledge-cloud'),
  ).toBeNull();
  expect(trayLinkArgs('openknowledge-cloud://settings', 'openknowledge-cloud')).toBeNull();
  expect(trayLinkArgs('openknowledge-cloud://screen?name=admin', 'openknowledge-cloud')).toBeNull();
  expect(
    trayLinkArgs(traySettingsLink('openknowledge', 'background-process'), 'openknowledge-cloud'),
  ).toBeNull();
});

test("a Home chat row's link reaches the spawned app", () => {
  const view = hostView([
    {
      id: 'h1',
      name: 'Claude Code',
      clientName: null,
      lastSeen: now - 5_000,
      chatState: 'working',
      cwd: null,
      pid: null,
      inApp: true,
      threadId: '0b6f3c1e-8a52-4d7e-9c3b-2f1a4e5d6c7b',
      projectSelector: null,
      projectId: null,
      home: { host: 'device' },
    },
  ]);
  const parsed = parseMenuView(JSON.parse(JSON.stringify(view)), () => {});
  const link = parsed.agents.find((agent) => agent.inApp)?.link ?? null;
  expect(link).toBe(
    'openknowledge-cloud://open?home=this-computer&thread=0b6f3c1e-8a52-4d7e-9c3b-2f1a4e5d6c7b',
  );
  expect(trayLinkArgs(link ?? '', 'openknowledge-cloud')).toEqual([link]);
});

test('with no host connected the tray shows nothing until its launch limit stops it, and a newer or unverified process takes precedence', () => {
  const down = {
    view: null,
    newerHost: false,
    unverified: false,
    launchLimit: null,
  };
  const glyph = (facts: Parameters<typeof trayMenuHost>[0]) =>
    menuLayout(trayMenuHost(facts), layoutOptions).glyph;
  expect(trayMenuHost(down)).toEqual({ kind: 'down', mode: 'starting' });
  expect(glyph(down)).toBe('none');
  const stopped = { ...down, launchLimit: 'never-started' } as const;
  expect(trayMenuHost(stopped)).toEqual({ kind: 'down', mode: 'never-started' });
  expect(glyph(stopped)).toBe('red');
  expect(trayMenuHost({ ...stopped, newerHost: true })).toEqual({
    kind: 'down',
    mode: 'version-mismatch',
  });
  expect(trayMenuHost({ ...stopped, unverified: true })).toEqual({
    kind: 'down',
    mode: 'unverified',
  });
  const view = menuView(
    {
      product: 'OpenKnowledge Cloud',
      agents: [],
      local: [],
      cloud: { reach: 'offline', projects: [] },
      folders: [],
      attention: { tone: 'gray' },
    },
    { home: '/home/me', now: 0, platform: 'linux', scheme: 'openknowledge-cloud' },
  );
  expect(trayMenuHost({ ...stopped, view })).toEqual({ kind: 'running', view });
  expect(glyph({ ...stopped, view })).toBe('gray');
});

test('the hold kinds and the need a host sends reach the tray, so a missing folder asks to be located', () => {
  const view = menuView(
    buildMenuModel({
      product: 'OpenKnowledge Cloud',
      activity: { agents: () => [], lastTouched: () => now },
      local: [],
      cloud: {
        reach: 'online',
        origin: 'https://app.openknowledge.com',
        projects: [{ id: 'p1', name: 'Team KB', backendId: 'b1', selector: 'team-kb' }],
      },
      folders: new Map([
        [
          'b1',
          {
            folder: '/home/me/kb',
            sync: {
              phase: 'paused',
              pending: 0,
              lastSyncedAt: null,
              pauseReason: null,
              holds: ['branch-mismatch', 'root-missing'],
            },
          },
        ],
      ]),
    }),
    { home: '/home/me', now, platform: 'linux', scheme: 'openknowledge-cloud' },
  );
  const parsed = parseMenuView(JSON.parse(JSON.stringify(view)), () => undefined);
  expect(parsed.folders[0]?.sync?.holds).toEqual(['branch-mismatch', 'root-missing']);
  expect(parsed.attention).toEqual({
    tone: 'red',
    needs: [{ kind: 'folder-missing', folder: { id: 'p1', name: 'Team KB' } }],
    offline: false,
  });
  expect(
    menuLayout({ kind: 'running', view: parsed }, layoutOptions).items.map((item) =>
      item.kind === 'separator' || item.kind === 'heading' ? item.kind : item,
    ),
  ).toContainEqual(
    expect.objectContaining({
      kind: 'project',
      icon: 'folder-search',
      name: 'Team KB',
      note: 'Folder missing',
      problem: true,
    }),
  );
});

test('a file whose automatic retries stopped keeps that state through the serialized host menu', () => {
  const view = hostView();
  const wire = {
    ...view,
    folders: [
      {
        id: 'stopped',
        name: 'Stopped',
        folder: '~/stopped',
        link: null,
        sync: {
          phase: 'needs-attention' as const,
          pending: 0,
          lastSyncedAt: null,
          pauseReason: null,
          stuck: [
            { relPath: 'notes.md', reason: 'internal', limitBytes: null, stopped: 'exhausted' },
          ],
        },
      },
    ],
  };
  const parsed = parseMenuView(JSON.parse(JSON.stringify(wire)), () => undefined);
  expect(parsed.folders[0]?.sync?.stuck?.[0]).toMatchObject({ stopped: 'exhausted' });
});

test('a folder that keeps trying to start keeps that state through the serialized host menu', () => {
  const view = hostView();
  const sync = {
    phase: 'paused' as const,
    pending: 0,
    lastSyncedAt: null,
    pauseReason: 'locked' as const,
    retrying: true,
  };
  const wire = {
    ...view,
    folders: [{ id: 'held', name: 'Held', folder: '~/held', sync, link: null }],
  };
  const parsed = parseMenuView(JSON.parse(JSON.stringify(wire)), () => undefined);
  expect(parsed.folders[0]?.sync).toMatchObject({ retrying: true });
});

test('an open brain only waiting to register and one the cloud refused both read blank, never as a problem row', () => {
  const view = hostView();
  const waiting = {
    phase: 'paused' as const,
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    holds: ['access-unavailable'],
    connecting: true,
  };
  const rowOf = (sync: typeof waiting | Omit<typeof waiting, 'connecting'>) => {
    const wire = {
      ...view,
      folders: [{ id: 'kb', name: 'Team KB', folder: '~/kb', sync, link: null }],
      openProjects: ['kb'],
    };
    const parsed = parseMenuView(JSON.parse(JSON.stringify(wire)), () => undefined);
    return menuLayout({ kind: 'running', view: parsed }, layoutOptions).items.find(
      (entry) => entry.kind === 'project' && entry.name === 'Team KB',
    );
  };
  expect(rowOf(waiting)).toMatchObject({ status: '', icon: 'cloud-sync', tone: null });
  expect(rowOf(waiting)).not.toHaveProperty('problem', true);
  const { connecting: _dropped, ...refused } = waiting;
  expect(rowOf(refused)).toMatchObject({ status: '', icon: 'cloud-sync' });
});

test('registration-only status survives the serialized host menu', () => {
  const view = hostView();
  const sync = {
    phase: 'paused' as const,
    pending: 0,
    lastSyncedAt: null,
    pauseReason: null,
    holds: ['outcome-checking'],
    registrationPending: true,
  };
  const wire = {
    ...view,
    folders: [
      { id: 'registration', name: 'Registration', folder: '~/registration', sync, link: null },
    ],
  };
  const parsed = parseMenuView(JSON.parse(JSON.stringify(wire)), () => undefined);
  expect(parsed.folders[0]?.sync).toMatchObject({ registrationPending: true });
});

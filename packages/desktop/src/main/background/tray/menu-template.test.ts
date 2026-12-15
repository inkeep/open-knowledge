import {
  type MenuAction,
  type MenuHost,
  type MenuItem,
  type MenuLayoutOptions,
  type MenuModel,
  menuLayout,
  menuView,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, test } from 'vitest';
import { trayMenuTemplate } from './menu-template.ts';

const now = 10 * 24 * 60 * 60_000;
const PRODUCT = 'OpenKnowledge Cloud';

type Sync = NonNullable<MenuModel['cloud']['projects'][number]['sync']>;

const upToDate: Sync = { phase: 'up-to-date', pending: 0, lastSyncedAt: null, pauseReason: null };

const agent = (
  name: string,
  lastSeen: number,
  extra: Partial<MenuModel['agents'][number]> = {},
) => ({
  id: name,
  name,
  clientName: null,
  lastSeen,
  chatState: null,
  cwd: '/home/me/code',
  pid: 42,
  inApp: false,
  threadId: null,
  projectSelector: null,
  projectId: null,
  project: null,
  projectName: null,
  ...extra,
});

const local = (name: string, serving: MenuModel['local'][number]['serving'] = 'idle') => ({
  id: `local-${name}`,
  name,
  path: `/home/me/${name}`,
  serving,
  lastTouched: null,
});

const cloud = (name: string, sync: Sync | null = null) => ({
  id: `cloud-${name}`,
  name,
  url: `https://app.example/projects/${name}`,
  folder: sync === null ? null : `/home/me/${name}`,
  sync,
  lastTouched: null,
});

const model = (overrides: Partial<MenuModel> = {}): MenuModel => {
  const built = {
    product: PRODUCT,
    mcp: { state: 'ready' as const, localUrl: 'http://127.0.0.1:24819/mcp', port: 24819 },
    agents: [
      agent('Claude Code', now, { projectName: 'notes' }),
      agent('OpenKnowledge chat', now, {
        inApp: true,
        chatState: 'working',
        threadId: 't1',
        projectId: 'p1',
        project: 'https://app.example/projects/Team KB',
        projectName: 'Team KB',
      }),
      agent('Codex', now - 4 * 60_000, { projectName: 'research' }),
    ],
    local: [local('notes', 'running'), local('research'), local('R&D'), local('ideas')],
    cloud: {
      reach: 'online' as const,
      projects: [
        cloud('Team KB', upToDate),
        cloud('Design', upToDate),
        cloud('Specs'),
        cloud('Roadmap'),
        cloud('Hiring'),
      ],
    },
    attention: { tone: 'none' as const },
    ...overrides,
  };
  return {
    ...built,
    folders:
      overrides.folders ??
      built.cloud.projects.flatMap(({ id, name, url, folder, sync, lastTouched }) =>
        folder === null ? [] : [{ id, name, url, folder, sync, lastTouched }],
      ),
  };
};

const running = (input: MenuModel, platform: string): MenuHost => ({
  kind: 'running',
  view: menuView(input, { home: '/home/me', now, platform, scheme: 'openknowledge-cloud' }),
});

const options = (overrides: Partial<MenuLayoutOptions> = {}): MenuLayoutOptions => ({
  product: PRODUCT,
  platform: 'win32',
  logPath: '/home/me/.openknowledge-cloud/logs/background-host.log',
  now,
  ...overrides,
});

const template = (host: MenuHost, overrides: Partial<MenuLayoutOptions> = {}) => {
  const performed: MenuAction[] = [];
  const items = trayMenuTemplate(
    menuLayout(host, options(overrides)),
    (action) => performed.push(action),
    () => null,
  );
  return { items, performed };
};

const shape = (items: readonly MenuItemConstructorOptions[]): string[] =>
  items.map((item) => {
    if (item.type === 'separator') return '---';
    const label = String(item.label);
    if (item.submenu !== undefined) return `${label} ›`;
    return item.enabled === false ? `(${label})` : label;
  });

const submenuOf = (items: readonly MenuItemConstructorOptions[], label: string) => {
  const parent = items.find((item) => item.label === label);
  if (!Array.isArray(parent?.submenu)) throw new Error(`no submenu under ${label}`);
  return parent.submenu as MenuItemConstructorOptions[];
};

const oneLine = (item: MenuItem): string => {
  if (item.kind === 'separator') return '---';
  if (item.kind === 'project') {
    const detail = item.problem ? item.note : item.status;
    return detail === '' ? item.name : `${item.name} · ${detail}`;
  }
  if (item.kind === 'agent')
    return [item.name, item.project, item.place, item.seen]
      .filter((part) => part !== null && part !== '')
      .join(' · ');
  return item.label;
};

const press = (items: readonly MenuItemConstructorOptions[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (found?.click === undefined) throw new Error(`${label} cannot be clicked`);
  found.click(undefined as never, undefined, undefined as never);
};

const CHAT = 'OpenKnowledge chat · Team KB';

describe('trayMenuTemplate', () => {
  test('a healthy tray menu is the header, in-app chats, Open, Settings and Quit, matching the macOS layout', () => {
    const { items } = template(running(model(), 'win32'));
    expect(shape(items)).toEqual([
      '(OpenKnowledge Cloud)',
      '---',
      'Brains ›',
      '---',
      '(Chats)',
      CHAT,
      '---',
      'Open OpenKnowledge Cloud',
      'Settings…',
      '---',
      'Quit OpenKnowledge Cloud',
    ]);
    const mac = menuLayout(running(model(), 'darwin'), options({ platform: 'darwin' }));
    expect(items.map((item) => item.label ?? '---')).toEqual(mac.items.map(oneLine));
  });

  test('no tray item carries a keyboard shortcut', () => {
    const all = (items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
      items.flatMap((item) => [
        item,
        ...(Array.isArray(item.submenu) ? all(item.submenu as MenuItemConstructorOptions[]) : []),
      ]);
    for (const host of [
      running(model(), 'win32'),
      { kind: 'down', mode: 'kept-stopping' } as const,
      { kind: 'down', mode: 'version-mismatch' } as const,
    ]) {
      const items = all(template(host).items);
      expect(items.length).toBeGreaterThan(5);
      expect(items.filter((item) => item.accelerator !== undefined)).toEqual([]);
      expect(items.filter((item) => item.registerAccelerator === true)).toEqual([]);
    }
  });

  test('a chat opens itself', () => {
    const { items, performed } = template(running(model(), 'win32'));
    press(items, CHAT);
    expect(performed).toEqual([{ kind: 'open-link', link: expect.stringContaining('thread=t1') }]);
  });

  test('a Home chat row names Home and its place, and a brain chat row names its brain', () => {
    const account = { server: 'https://app.example', accountId: 'acct-1' };
    const workspace = (workspaceId: string) => ({ host: 'cloud' as const, account, workspaceId });
    const chat = (name: string, minutesAgo: number, extra: Partial<MenuModel['agents'][number]>) =>
      agent(name, now - minutesAgo * 60_000, {
        inApp: true,
        cwd: null,
        pid: null,
        threadId: name,
        ...extra,
      });
    const agents = [
      chat('Help me migrate', 0, { home: { host: 'device' } }),
      chat('Draft a plan', 1, { home: workspace('ws-1'), homeName: 'Acme' }),
      chat('Plan the launch', 2, { home: workspace('ws-2'), homeName: 'Beta Co' }),
      chat('Sketch ideas', 3, { home: workspace('ws-3') }),
      chat('Summarize meeting', 4, { projectId: 'p1', projectName: 'Wine' }),
    ];
    const chatRows = (platform: string) =>
      shape(template(running(model({ agents }), platform), { platform }).items).filter((label) =>
        agents.some((row) => label.startsWith(`${row.name} · `)),
      );
    expect(chatRows('darwin')).toEqual([
      'Help me migrate · Home · This Mac',
      'Draft a plan · Home · Acme',
      'Plan the launch · Home · Beta Co',
      'Sketch ideas · Home · Cloud',
      'Summarize meeting · Wine',
    ]);
    expect(chatRows('win32')[0]).toBe('Help me migrate · Home · This Computer');
  });

  test('past five chats the tray shows the five most recent and a Chats submenu with every chat', () => {
    const agents = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'].map((name, index) =>
      agent(name, now - index * 60_000, {
        inApp: true,
        projectName: 'notes',
        chatState: index === 0 ? 'working' : 'ready',
      }),
    );
    const { items } = template(running(model({ agents }), 'win32'));
    expect(shape(items).filter((label) => /^A\d/.test(label))).toEqual([
      'A1 · notes',
      'A2 · notes',
      'A3 · notes',
      'A4 · notes',
      'A5 · notes',
    ]);
    expect(shape(submenuOf(items, 'Chats')).map((label) => label.split(' · ')[0])).toEqual([
      'A1',
      'A2',
      'A3',
      'A4',
      'A5',
      'A6',
    ]);
  });

  test('offline shows one disabled Offline line, with no button', () => {
    const { items } = template(running(model({ attention: { tone: 'gray' } }), 'win32'));
    expect(shape(items).slice(0, 3)).toEqual(['(OpenKnowledge Cloud)', '(Offline)', '---']);
  });

  test('a need is one row under Problems that names it and opens its fix', () => {
    const { items, performed } = template(
      running(
        model({
          attention: { tone: 'red', needs: [{ kind: 'sign-in', folder: null }], offline: false },
        }),
        'win32',
      ),
    );
    expect(shape(items).slice(0, 5)).toEqual([
      '(OpenKnowledge Cloud)',
      '---',
      '(Problems)',
      'Sign In… · Signed out of Cloud',
      '---',
    ]);
    press(items, 'Sign In… · Signed out of Cloud');
    expect(performed).toEqual([{ kind: 'sign-in' }]);
  });

  test('with no chats there is no chats section and no line saying so', () => {
    const { items } = template(running(model({ agents: [agent('Codex', now)] }), 'win32'));
    expect(shape(items)).toEqual([
      '(OpenKnowledge Cloud)',
      '---',
      'Brains ›',
      '---',
      'Open OpenKnowledge Cloud',
      'Settings…',
      '---',
      'Quit OpenKnowledge Cloud',
    ]);
  });

  test('the Brains submenu lists every brain on one line, with ampersands kept literal', () => {
    const { items, performed } = template(running(model(), 'linux'), { platform: 'linux' });
    expect(shape(submenuOf(items, 'Brains'))).toEqual([
      '(On This Computer)',
      'notes',
      'research',
      'R&&D',
      'ideas',
      'Team KB',
      'Design',
      '---',
      '(Cloud)',
      'Specs',
      'Roadmap',
      'Hiring',
    ]);
    press(submenuOf(items, 'Brains'), 'Specs');
    expect(performed).toEqual([
      { kind: 'open-link', link: expect.stringMatching(/^openknowledge-cloud:\/\/open\?/) },
    ]);
  });

  test('open brain windows are one line each, and a click focuses that brain', () => {
    const { items, performed } = template(
      running({ ...model(), openProjects: ['local-R&D', 'cloud-Specs'] }, 'win32'),
    );
    expect(shape(items).slice(1, 5)).toEqual(['---', 'Brains ›', 'R&&D', 'Specs']);
    expect(items.find((item) => item.label === 'R&&D')?.toolTip).toBe('~/R&D');
    expect(items.find((item) => item.label === 'Specs')).not.toHaveProperty('toolTip');
    press(items, 'R&&D');
    expect(performed).toEqual([
      { kind: 'open-link', link: 'openknowledge-cloud://open?brain=%2Fhome%2Fme%2FR%26D' },
    ]);
  });

  test('with open brain windows the Windows and Linux main menus match the macOS layout item for item', () => {
    const input = { ...model(), openProjects: ['local-notes', 'cloud-Team KB'] };
    const mac = menuLayout(running(input, 'darwin'), options({ platform: 'darwin' })).items;
    expect(mac.map(oneLine)).toContain('notes');
    for (const platform of ['win32', 'linux'] as const) {
      const { items } = template(running(input, platform), { platform });
      expect(items.map((item) => item.label ?? '---')).toEqual(mac.map(oneLine));
    }
  });

  test('a tray older than the running background process offers Reopen Tray', () => {
    const { items, performed } = template({ kind: 'down', mode: 'version-mismatch' });
    expect(shape(items).slice(1, 4)).toEqual([
      '(Update OpenKnowledge Cloud)',
      '(Already updated? Reopen the tray to finish.)',
      'Reopen Tray',
    ]);
    press(items, 'Reopen Tray');
    expect(performed).toEqual([{ kind: 'reopen-client' }]);
  });

  test('stopped offers Restart and Report a Problem…', () => {
    const { items, performed } = template({ kind: 'down', mode: 'kept-stopping' });
    expect(shape(items).slice(1, 4)).toEqual([
      '(Sync and AI tools are stopped)',
      'Restart',
      'Report a Problem…',
    ]);
    press(items, 'Restart');
    press(items, 'Report a Problem…');
    expect(performed).toEqual([{ kind: 'try-again' }, { kind: 'report-problem' }]);
  });

  test('every host-down state renders its layout line for line', () => {
    for (const mode of [
      'starting',
      'kept-stopping',
      'never-started',
      'version-mismatch',
      'unverified',
    ] as const) {
      const layout = menuLayout({ kind: 'down', mode }, options());
      const items = trayMenuTemplate(
        layout,
        () => undefined,
        () => null,
      );
      expect(items.map((item) => item.label ?? '---')).toEqual(
        layout.items.map((item) => (item.kind === 'separator' ? '---' : item.label)),
      );
      expect(items.some((item) => item.submenu !== undefined)).toBe(false);
    }
  });

  test('every row the layout gives an icon shows that icon', () => {
    const layout = menuLayout(
      running({ ...model(), openProjects: ['local-notes', 'cloud-Team KB'] }, 'win32'),
      options(),
    );
    const items = trayMenuTemplate(
      layout,
      () => {},
      (icon, tone) => `icon:${icon}|${tone ?? ''}`,
    );
    const icons = items.map((entry) => (entry.type === 'separator' ? '---' : (entry.icon ?? null)));
    expect(icons).toEqual(
      layout.items.map((item) =>
        item.kind === 'separator'
          ? '---'
          : item.kind === 'heading' || item.icon === null
            ? null
            : `icon:${item.icon}|${item.tone ?? ''}`,
      ),
    );
    expect(icons).toContain('icon:folder|');
    expect(icons).toContain('icon:chat|active');
  });

  test('a row whose icon file is missing still shows, without an icon', () => {
    const items = trayMenuTemplate(
      menuLayout(running(model(), 'win32'), options()),
      () => {},
      () => null,
    );
    expect(items.every((item) => item.icon === undefined)).toBe(true);
  });
});

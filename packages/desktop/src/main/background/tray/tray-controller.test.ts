import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  type LaunchLimitCause,
  type MenuModel,
  menuView,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { afterEach, expect, test } from 'vitest';
import { createTrayController, type TrayHandle } from './tray-controller.ts';

type Template = MenuItemConstructorOptions[];

const PRODUCT = DESKTOP_PRODUCTS.cloud;
const start = Date.UTC(2026, 9, 15, 12);

class FakeTray implements TrayHandle<Template, string> {
  image: string | null;
  toolTip = '';
  contextMenu: Template | null = null;
  contextMenusSet = 0;
  readonly popups: Template[] = [];
  readonly listeners = new Map<string, () => void>();
  destroyed = false;
  constructor(image: string | null) {
    this.image = image;
  }
  setImage(image: string) {
    this.image = image;
  }
  setToolTip(text: string) {
    this.toolTip = text;
  }
  setContextMenu(menu: Template | null) {
    this.contextMenu = menu;
    this.contextMenusSet += 1;
  }
  popUpContextMenu(menu: Template) {
    this.popups.push(menu);
  }
  on(event: 'click' | 'right-click', listener: () => void) {
    this.listeners.set(event, listener);
  }
  destroy() {
    this.destroyed = true;
  }
  fire(event: 'click' | 'right-click') {
    const listener = this.listeners.get(event);
    if (listener === undefined) throw new Error(`no ${event} listener`);
    listener();
  }
}

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const model = (overrides: Partial<MenuModel> = {}): MenuModel => ({
  product: PRODUCT.productName,
  agents: [
    {
      id: 'a1',
      name: 'Claude Code',
      clientName: null,
      lastSeen: start,
      chatState: 'working',
      cwd: '/home/me/notes',
      pid: 9,
      inApp: true,
      threadId: null,
      projectSelector: null,
      projectId: null,
      project: null,
      projectName: 'notes',
    },
  ],
  local: [
    { id: 'l1', name: 'notes', path: '/home/me/notes', serving: 'running', lastTouched: null },
  ],
  cloud: { reach: 'online', projects: [] },
  folders: [],
  openProjects: ['l1'],
  attention: { tone: 'none' },
  ...overrides,
});

const reply = (input: MenuModel) =>
  JSON.parse(
    JSON.stringify(
      menuView(input, {
        home: '/home/me',
        now: start,
        platform: 'linux',
        scheme: PRODUCT.protocolScheme,
      }),
    ),
  ) as unknown;

function rig(
  platform: 'win32' | 'linux',
  options: { replies?: unknown[]; connected?: boolean } = {},
) {
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-controller-'));
  homes.push(home);
  const paths = backgroundHostPaths(PRODUCT, home);
  const trays: FakeTray[] = [];
  const timers: { ms: number; run: () => void }[] = [];
  const requests: { kind: string; params: Record<string, unknown> | undefined }[] = [];
  const opened: string[][] = [];
  const copied: string[] = [];
  const effects: string[] = [];
  const replies = [...(options.replies ?? [])];
  let now = start;
  let dark = false;
  let connected = options.connected ?? true;
  const facts: { newerHost: boolean; unverified: boolean; launchLimit: LaunchLimitCause | null } = {
    newerHost: false,
    unverified: false,
    launchLimit: null,
  };
  const client = {
    request: async (kind: string, params?: Record<string, unknown>) => {
      requests.push({ kind, params });
      return replies.shift();
    },
  };
  const controller = createTrayController<Template, string>({
    platform,
    productName: PRODUCT.productName,
    protocolScheme: PRODUCT.protocolScheme,
    paths,
    electron: {
      createTray: (image) => {
        const tray = new FakeTray(image);
        trays.push(tray);
        return tray;
      },
      buildMenu: (template) => template,
      loadIcon: (files) => files.file,
      menuIcon: (icon, tone, darkMenu) => `${icon}|${tone ?? ''}|${darkMenu ? 'dark' : 'light'}`,
    },
    facts: () => facts,
    control: () => (connected ? client : null),
    darkTaskbar: () => false,
    darkMenu: () => dark,
    now: () => now,
    every: (ms, run) => {
      timers.push({ ms, run });
    },
    openApp: (args) => opened.push(args),
    copy: (text) => copied.push(text),
    revealLog: (path) => effects.push(`reveal ${path}`),
    tryAgain: () => {
      facts.launchLimit = null;
      effects.push('try again');
    },
    reopen: () => effects.push('reopen'),
    quit: () => effects.push('quit'),
    log: () => undefined,
  });
  return {
    paths,
    controller,
    trays,
    timers,
    requests,
    opened,
    copied,
    effects,
    facts,
    tray: () => {
      const tray = trays.at(-1);
      if (tray === undefined) throw new Error('no tray was created');
      return tray;
    },
    advance: (ms: number) => {
      now += ms;
    },
    disconnect: () => {
      connected = false;
    },
    darkMenu: (next: boolean) => {
      dark = next;
    },
  };
}

const labels = (template: Template | null | undefined): string[] =>
  (template ?? []).map((item) => (item.type === 'separator' ? '---' : String(item.label)));

const press = (template: Template | null | undefined, label: string) => {
  const found = (template ?? []).find((item) => item.label === label);
  if (found?.click === undefined) throw new Error(`${label} cannot be clicked`);
  found.click(undefined as never, undefined, undefined as never);
};

const iconOf = (template: Template | null | undefined, label: string) =>
  (template ?? []).find((item) => String(item.label).startsWith(label))?.icon;

const icons = (template: Template | null | undefined): unknown[] =>
  (template ?? []).flatMap((item) => [
    ...(item.icon === undefined ? [] : [item.icon]),
    ...(Array.isArray(item.submenu) ? icons(item.submenu as Template) : []),
  ]);

test('every tray row carries the icon and tone its layout names', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  const menu = t.tray().contextMenu;
  expect(iconOf(menu, 'Claude Code')).toBe('chat|active|light');
  expect(iconOf(menu, 'Settings')).toBe('settings||light');
  expect(iconOf(menu, 'notes')).toBe('folder||light');
});

test('on Linux a change of menu theme rebuilds an unchanged menu with icons drawn for the new theme', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  const set = t.tray().contextMenusSet;
  t.controller.render();
  expect(t.tray().contextMenusSet).toBe(set);
  t.darkMenu(true);
  t.controller.render();
  expect(t.tray().contextMenusSet).toBe(set + 1);
  const drawn = icons(t.tray().contextMenu);
  expect(drawn.length).toBeGreaterThan(0);
  for (const icon of drawn) expect(String(icon)).toMatch(/\|dark$/);
});

test('on Windows each right-click pops up the menu with icons drawn for the menu theme at that moment', async () => {
  const t = rig('win32', { replies: [reply(model()), reply(model()), reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  t.tray().fire('right-click');
  t.darkMenu(true);
  t.tray().fire('right-click');
  const [light, dark] = t.tray().popups.map(icons);
  expect(light?.length).toBeGreaterThan(0);
  for (const icon of light ?? []) expect(String(icon)).toMatch(/\|light$/);
  expect(dark?.length).toBeGreaterThan(0);
  for (const icon of dark ?? []) expect(String(icon)).toMatch(/\|dark$/);
});

test('on Windows a left click opens the app and the tray never sets a context menu', async () => {
  const t = rig('win32', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  t.tray().fire('click');
  expect(t.opened).toEqual([[]]);
  expect(t.tray().contextMenusSet).toBe(0);
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud');
  expect(t.tray().image).toBe('none-light.ico');
});

test('on Windows a right click pops up the cached menu at once, asks the host as a menu open, and renders the reply', async () => {
  const offline = model({ attention: { tone: 'gray' } });
  const t = rig('win32', { replies: [reply(model()), reply(offline)] });
  t.controller.show();
  await t.controller.refresh(false);
  expect(t.requests).toEqual([{ kind: 'menu-view', params: {} }]);
  t.tray().fire('right-click');
  expect(t.requests.at(-1)).toEqual({ kind: 'menu-view', params: { menuOpen: true } });
  const [popup] = t.tray().popups;
  expect(labels(popup)).toEqual([
    'OpenKnowledge Cloud',
    '---',
    'Brains',
    'notes',
    '---',
    'Chats',
    'Claude Code · notes',
    '---',
    'Open OpenKnowledge Cloud',
    'Settings…',
    '---',
    'Quit OpenKnowledge Cloud',
  ]);
  await Promise.resolve();
  await Promise.resolve();
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud, offline');
  expect(t.tray().image).toBe('gray-light.ico');
  t.tray().fire('right-click');
  expect(labels(t.tray().popups[1])[1]).toBe('Offline');
});

test('on Linux the tray sets one menu with no hide item, opens the app on click, and keeps chat rows as they are each minute without asking the host', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  const menu = t.tray().contextMenu;
  expect(labels(menu)).toEqual([
    'OpenKnowledge Cloud',
    '---',
    'Brains',
    'notes',
    '---',
    'Chats',
    'Claude Code · notes',
    '---',
    'Open OpenKnowledge Cloud',
    'Settings…',
    '---',
    'Quit OpenKnowledge Cloud',
  ]);
  t.tray().fire('click');
  expect(t.opened).toEqual([[]]);
  expect(t.timers.map((timer) => timer.ms)).toEqual([60_000]);
  const asked = t.requests.length;
  t.advance(3 * 60_000);
  for (const timer of t.timers) timer.run();
  expect(labels(t.tray().contextMenu)).toContain('Claude Code · notes');
  expect(t.requests.length).toBe(asked);
  expect(t.tray().listeners.has('right-click')).toBe(false);
});

test('on Linux the menu is replaced only when what it shows changes, not on every minute tick', async () => {
  const [agent] = model().agents;
  if (agent === undefined) throw new Error('model has no agent');
  const waiting = model({ agents: [{ ...agent, chatState: 'needs-you' }] });
  const t = rig('linux', { replies: [reply(model()), reply(waiting)] });
  t.controller.show();
  await t.controller.refresh(false);
  const set = t.tray().contextMenusSet;
  for (const timer of t.timers) timer.run();
  t.controller.render();
  t.advance(3 * 60_000);
  for (const timer of t.timers) timer.run();
  expect(t.tray().contextMenusSet).toBe(set);
  await t.controller.refresh(false);
  expect(t.tray().contextMenusSet).toBe(set + 1);
  expect(iconOf(t.tray().contextMenu, 'Claude Code')).toBe('chat|warning|light');
});

test('on Linux an agent request time or process id that changes nothing the menu shows does not replace the menu', async () => {
  const seenAgain = model();
  const [agent] = seenAgain.agents;
  if (agent === undefined) throw new Error('model has no agent');
  const moved = model({ agents: [{ ...agent, lastSeen: start - 20_000, pid: 10 }] });
  const t = rig('linux', { replies: [reply(model()), reply(moved)] });
  t.controller.show();
  await t.controller.refresh(false);
  const set = t.tray().contextMenusSet;
  await t.controller.refresh(false);
  expect(labels(t.tray().contextMenu)).toContain('Claude Code · notes');
  expect(t.tray().contextMenusSet).toBe(set);
});

test('on Linux a menu whose rows read the same but now open another brain is replaced, so a click opens the brain shown', async () => {
  const moved = model({
    local: [
      {
        id: 'l1',
        name: 'notes',
        path: '/home/me/elsewhere/notes',
        serving: 'running',
        lastTouched: null,
      },
    ],
  });
  const t = rig('linux', { replies: [reply(model()), reply(moved)] });
  t.controller.show();
  await t.controller.refresh(false);
  const before = labels(t.tray().contextMenu);
  await t.controller.refresh(false);
  expect(labels(t.tray().contextMenu)).toEqual(before);
  press(t.tray().contextMenu, 'notes');
  expect(t.opened).toEqual([[expect.stringContaining('%2Fhome%2Fme%2Felsewhere%2Fnotes')]]);
});

test('Settings opens the background-process Settings screen and Open opens the app', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  press(t.tray().contextMenu, 'Settings…');
  press(t.tray().contextMenu, 'Open OpenKnowledge Cloud');
  expect(t.opened).toEqual([
    ['openknowledge-cloud://screen?name=settings&section=background-process'],
    [],
  ]);
});

test('with the shared MCP address unavailable, its problem row opens Agent connections', async () => {
  const t = rig('linux', {
    replies: [
      reply(
        model({
          attention: {
            tone: 'red',
            needs: [{ kind: 'port-in-use', folder: null }],
            offline: false,
          },
        }),
      ),
    ],
  });
  t.controller.show();
  await t.controller.refresh(false);
  press(t.tray().contextMenu, 'MCP Port in Use · Another app is using it');
  expect(t.opened).toEqual([
    ['openknowledge-cloud://screen?name=settings&section=agent-connections'],
  ]);
});

test('signed out of Cloud, Sign In… opens the app at its sign-in, not just the app', async () => {
  const t = rig('linux', {
    replies: [
      reply(
        model({
          attention: {
            tone: 'red',
            needs: [{ kind: 'sign-in', folder: null }],
            offline: false,
          },
        }),
      ),
    ],
  });
  t.controller.show();
  await t.controller.refresh(false);
  press(t.tray().contextMenu, 'Sign In… · Signed out of Cloud');
  expect(t.opened).toEqual([['openknowledge-cloud://screen?name=sign-in']]);
});

test('a brain row opens that brain in the app', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  press(t.tray().contextMenu, 'notes');
  expect(t.opened).toEqual([[expect.stringMatching(/^openknowledge-cloud:\/\/open\?brain=/)]]);
});

test('a tray that has stopped trying shows the red icon and says sync and AI tools are stopped; Report a Problem… opens the app’s bug report and Restart starts again quietly', () => {
  const t = rig('linux', { connected: false });
  t.facts.launchLimit = 'kept-stopping';
  t.controller.show();
  expect(t.tray().image).toBe('red-outline.png');
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud, needs you: sync and AI tools are stopped');
  expect(labels(t.tray().contextMenu)[1]).toBe('Sync and AI tools are stopped');
  press(t.tray().contextMenu, 'Report a Problem…');
  expect(t.opened).toEqual([['openknowledge-cloud://screen?name=report-bug']]);
  press(t.tray().contextMenu, 'Restart');
  expect(t.effects).toEqual(['try again']);
  expect(labels(t.tray().contextMenu)[1]).toBe('---');
  expect(t.tray().image).toBe('none-outline.png');
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud');
});

test('Quit hands the whole quit to the tray, running or once it has stopped trying', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  await t.controller.refresh(false);
  press(t.tray().contextMenu, 'Quit OpenKnowledge Cloud');
  const stopped = rig('win32', { connected: false });
  stopped.facts.launchLimit = 'kept-stopping';
  stopped.controller.show();
  stopped.tray().fire('right-click');
  press(stopped.tray().popups[0], 'Quit OpenKnowledge Cloud');
  expect([t.effects, stopped.effects]).toEqual([['quit'], ['quit']]);
});

test('beside a newer background process Reopen Tray restarts the tray', () => {
  const t = rig('win32', { connected: false });
  t.facts.newerHost = true;
  t.controller.show();
  t.tray().fire('right-click');
  expect(t.requests).toEqual([]);
  press(t.tray().popups[0], 'Reopen Tray');
  expect(t.effects).toEqual(['reopen']);
});

test('a connected host whose view has not arrived shows nothing yet', async () => {
  const t = rig('linux', { replies: [undefined] });
  t.controller.show();
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud');
  await t.controller.refresh(false);
  expect(t.tray().toolTip).toBe('OpenKnowledge Cloud');
  expect(t.tray().image).toBe('none-outline.png');
  expect(labels(t.tray().contextMenu)).not.toContain('Quit OpenKnowledge Cloud');
});

test('a reply from a host the tray already lost is dropped', async () => {
  const t = rig('linux', { replies: [reply(model())] });
  t.controller.show();
  const pending = t.controller.refresh(false);
  t.disconnect();
  t.controller.disconnected();
  await pending;
  expect(labels(t.tray().contextMenu)).not.toContain('Claude Code · notes');
});

test('with no system tray the controller logs and keeps running', () => {
  const logged: string[] = [];
  const home = mkdtempSync(join(tmpdir(), 'ok-tray-none-'));
  homes.push(home);
  const controller = createTrayController<Template, string>({
    platform: 'linux',
    productName: PRODUCT.productName,
    protocolScheme: PRODUCT.protocolScheme,
    paths: backgroundHostPaths(PRODUCT, home),
    electron: {
      createTray: () => {
        throw new Error('no tray');
      },
      buildMenu: (template) => template,
      loadIcon: (files) => files.file,
      menuIcon: () => null,
    },
    facts: () => ({ newerHost: false, unverified: false, launchLimit: null }),
    control: () => null,
    darkTaskbar: () => false,
    darkMenu: () => false,
    now: () => start,
    every: () => undefined,
    openApp: () => undefined,
    copy: () => undefined,
    revealLog: () => undefined,
    tryAgain: () => undefined,
    reopen: () => undefined,
    quit: () => undefined,
    log: (_fields, message) => logged.push(message),
  });
  controller.show();
  controller.render();
  expect(logged).toEqual([
    'no system tray is available; the background process keeps running without one',
  ]);
});

test('recreating the tray replaces a shown icon with the current state', () => {
  const t = rig('linux', { connected: false });
  t.facts.launchLimit = 'kept-stopping';
  t.controller.show();
  t.controller.recreate();
  expect(t.trays).toHaveLength(2);
  expect(t.trays[0]?.destroyed).toBe(true);
  expect(t.tray().image).toBe('red-outline.png');
  expect(labels(t.tray().contextMenu)[1]).toBe('Sync and AI tools are stopped');
  t.tray().fire('click');
  expect(t.opened).toEqual([[]]);
});

test('recreating the icon keeps one minute timer for ageing agent rows', () => {
  const t = rig('linux', { connected: false });
  t.controller.show();
  t.controller.show();
  t.controller.recreate();
  expect(t.trays).toHaveLength(2);
  expect(t.timers.map((timer) => timer.ms)).toEqual([60_000]);
});

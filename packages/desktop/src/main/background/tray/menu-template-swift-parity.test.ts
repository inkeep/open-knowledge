import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type MenuAction,
  type MenuLayout,
  type MenuLayoutOptions,
  menuLayout,
} from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, test } from 'vitest';
import { MENU_FIXTURE_PATH } from '../../../../scripts/background-presentation/menu-fixture.ts';
import { trayMenuTemplate } from './menu-template.ts';
import { parseMenuView, trayMenuHost } from './tray-view.ts';

interface ParityState {
  readonly name: string;
  readonly state: string;
  readonly layout: MenuLayout;
  readonly view: unknown;
}

interface HostDownParityState {
  readonly name: string;
  readonly state: string;
  readonly layout: MenuLayout;
  readonly owner: 'none' | 'version-mismatch' | 'unverified';
  readonly launchLimit: 'kept-stopping' | 'never-started' | null;
}

const fixture: {
  readonly product: string;
  readonly now: number;
  readonly parity: readonly ParityState[];
  readonly hostDownParity: readonly HostDownParityState[];
} = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', '..', '..', '..', MENU_FIXTURE_PATH), 'utf8'),
);

const showLogPath = (layout: MenuLayout): string | null => {
  for (const item of layout.items)
    if ('action' in item && item.action?.kind === 'show-log') return item.action.path;
  return null;
};

const darwinOptions = (layout: MenuLayout): MenuLayoutOptions => ({
  product: fixture.product,
  platform: 'darwin',
  logPath: showLogPath(layout) ?? '',
  now: fixture.now,
});

const render = (name: string) => {
  const state = fixture.parity.find((entry) => entry.name === name);
  if (state === undefined) throw new Error(`no parity state ${name}`);
  const performed: MenuAction[] = [];
  const items = trayMenuTemplate(
    state.layout,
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

const press = (items: readonly MenuItemConstructorOptions[], label: string) => {
  const found = items.find((item) => item.label === label);
  if (found?.click === undefined) throw new Error(`${label} cannot be clicked`);
  found.click(undefined as never, undefined, undefined as never);
};

describe('the tray on the shared states the menu bar tests also decode', () => {
  test('a disk that filled up while two brains are open and an in-app chat runs shows one need, the open brains and the chat, and never the external agents', () => {
    const { items, performed } = render('open-windows-and-agents');
    expect(shape(items)).toEqual([
      '(OpenKnowledge Cloud)',
      '---',
      '(Problems)',
      'Disk Full · Sync paused',
      '---',
      'Brains ›',
      'Team KB',
      'notes',
      '---',
      '(Chats)',
      'Plan the Q3 launch · Team KB',
      '---',
      'Open OpenKnowledge Cloud',
      'Settings…',
      '---',
      'Quit OpenKnowledge Cloud',
    ]);
    press(items, 'notes');
    press(items, 'Team KB');
    expect(performed).toEqual([
      { kind: 'open-link', link: 'openknowledge-cloud://open?brain=%2FUsers%2Fme%2Fnotes' },
      {
        kind: 'open-link',
        link: 'openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-kb',
      },
    ]);
  });

  test('no open window and no chat leave out both sections with no line saying so', () => {
    const { items } = render('no-windows-no-agents');
    expect(shape(items)).toEqual([
      '(OpenKnowledge Cloud)',
      '---',
      '(Problems)',
      'Disk Full · Sync paused',
      '---',
      'Brains ›',
      '---',
      'Open OpenKnowledge Cloud',
      'Settings…',
      '---',
      'Quit OpenKnowledge Cloud',
    ]);
  });
});

test('a Git pause reads as the brain and why on one line in the tray', () => {
  const { items } = render('git-other-branch');
  expect(shape(items)).toContain('Team KB · On feat/redesign');
});

describe('the tray derives every shared state from what core sends and writes', () => {
  test('every running state parses from the host view into the layout the menu bar is sent', () => {
    expect(fixture.parity.map((entry) => [entry.name, entry.state])).toEqual([
      ['open-windows-and-agents', 'needs-you'],
      ['no-windows-no-agents', 'needs-you'],
      ['up-to-date', 'quiet'],
      ['back-online', 'back-online'],
      ['git-other-branch', 'needs-you'],
      ['git-branch-deleted', 'needs-you'],
      ['git-no-branch', 'needs-you'],
      ['git-operation-running', 'quiet'],
      ['git-submodule', 'needs-you'],
      ['git-data-removed', 'needs-you'],
      ['mixed-offline-and-git-pause', 'needs-you'],
      ['mixed-two-brains-and-a-chat', 'needs-you'],
      ['mixed-more-than-three', 'needs-you'],
      ['chat-needs-you', 'quiet'],
      ['sync-stopped', 'needs-you'],
      ['folder-missing', 'needs-you'],
      ['disk-full', 'needs-you'],
      ['storage-full', 'needs-you'],
      ['syncing', 'quiet'],
      ['offline', 'offline'],
      ['signed-out', 'needs-you'],
      ['signed-out-offline', 'offline'],
      ['port-in-use', 'needs-you'],
      ['folder-connecting', 'quiet'],
      ['folder-registering-changes', 'quiet'],
      ['folder-refused', 'quiet'],
      ['not-synced-files', 'quiet'],
    ]);
    for (const entry of fixture.parity) {
      const logged: string[] = [];
      const view = parseMenuView(entry.view, (_fields, message) => logged.push(message));
      expect(logged, entry.name).toEqual([]);
      expect(
        menuLayout({ kind: 'running', view }, darwinOptions(entry.layout)),
        entry.name,
      ).toEqual(entry.layout);
    }
  });

  test('every host-down state the tray derives from its facts is the layout the menu bar derives from the same facts', () => {
    expect(
      fixture.hostDownParity.map((entry) => [entry.launchLimit, entry.owner, entry.state]),
    ).toEqual([
      [null, 'none', 'starting'],
      [null, 'version-mismatch', 'version-mismatch'],
      [null, 'unverified', 'unverified'],
      ['kept-stopping', 'none', 'stopped'],
      ['kept-stopping', 'version-mismatch', 'version-mismatch'],
      ['kept-stopping', 'unverified', 'unverified'],
      ['never-started', 'none', 'stopped'],
      ['never-started', 'version-mismatch', 'version-mismatch'],
      ['never-started', 'unverified', 'unverified'],
    ]);
    for (const entry of fixture.hostDownParity) {
      const host = trayMenuHost({
        view: null,
        newerHost: entry.owner === 'version-mismatch',
        unverified: entry.owner === 'unverified',
        launchLimit: entry.launchLimit,
      });
      expect(menuLayout(host, darwinOptions(entry.layout)), entry.name).toEqual(entry.layout);
    }
  });
});

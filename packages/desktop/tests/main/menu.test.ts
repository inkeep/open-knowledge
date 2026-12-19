import { EventEmitter } from 'node:events';
import { ALL_FILE_OPS_CAPABILITIES, menuLabelForPlatform } from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind, OkMenuAction } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, test, vi } from 'vitest';
import {
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
  workspace,
} from '../../src/main/landing/references.test-helper.ts';
import {
  buildDockMenuTemplate,
  buildMenuTemplate,
  buildWindowsTaskbarTasks,
  type MenuDeps,
  type ViewMenuWindow,
} from '../../src/main/menu.ts';
import { EditorServerCapabilitiesRegistry } from '../../src/main/server-capabilities-registry.ts';
import { NEW_WINDOW_ARGUMENT } from '../../src/main/url-scheme.ts';
import {
  buildViewMenuStateDeps,
  createDefaultEditorViewMenuState,
  EditorViewMenuStateRegistry,
} from '../../src/main/view-menu-state.ts';
import { viewMenuWindowFor } from '../../src/main/view-menu-window.ts';
import type { EditorViewMenuStateSnapshot } from '../../src/shared/ipc-channels.ts';

const REVEAL_LABEL = menuLabelForPlatform('revealInFinder', process.platform);
const TRASH_LABEL = menuLabelForPlatform('moveToTrash', process.platform);

function makeDeps(overrides: Partial<MenuDeps> = {}): MenuDeps {
  return {
    appName: 'OpenKnowledge',
    spellCheckEnabled: true,
    showDevToolsMenu: true,
    terminalCapable: true,
    dialog: {} as MenuDeps['dialog'],
    errorDialogParent: () => null,

    openExternalUrl: vi.fn(() => {}),
    onZoom: vi.fn(() => {}),
    ...overrides,
  };
}

function findByLabel(
  items: readonly MenuItemConstructorOptions[],
  searchLabel: string,
): MenuItemConstructorOptions | undefined {
  for (const item of items) {
    if (item.label === searchLabel) return item;
    const sub = item.submenu;
    if (Array.isArray(sub)) {
      const found = findByLabel(sub, searchLabel);
      if (found) return found;
    }
  }
  return undefined;
}

function buildMenuTemplateForPlatform(
  platform: NodeJS.Platform,
  deps: MenuDeps,
): MenuItemConstructorOptions[] {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  try {
    return buildMenuTemplate(deps);
  } finally {
    Object.defineProperty(process, 'platform', { configurable: true, value: original });
  }
}

describe('which window the View menu serves', () => {
  const views = {
    home: { kind: 'home', place: { host: 'device' } },
    brain: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
    signedOut: { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) },
    other: { kind: 'other', place: null },
  } satisfies Record<string, WindowView>;

  test('no focused app window serves no window', () => {
    expect(viewMenuWindowFor(null, undefined, false)).toBeNull();
  });

  test.each(['lone-file', 'note', 'terminal'] as const)(
    'a focused %s window keeps its own kind',
    (kind) => {
      expect(viewMenuWindowFor(kind, undefined, false)).toBe(kind);
    },
  );

  test.each([
    ['Home', 'home', views.home, false],
    ['a brain editor', 'main', views.brain, true],
    [
      'a Cloud brain editor',
      'main',
      { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' },
      true,
    ],
    ['another page', null, views.other, false],
    ['another page with an editor', 'main', views.other, true],
    ['the signed-out Cloud arrival', null, views.signedOut, false],
    ['nothing yet', null, undefined, false],
    ['an editor before its view report', 'main', undefined, true],
  ] satisfies ReadonlyArray<
    readonly [string, ViewMenuWindow | null, WindowView | undefined, boolean]
  >)('a focused main window showing %s serves %s', (_label, expected, view, editorMenuEnabled) => {
    expect(viewMenuWindowFor('main', view, editorMenuEnabled)).toBe(expected);
  });
});

describe('focused window menu availability', () => {
  const history = ['Back', 'Forward'];
  const sidebar = 'Hide sidebar';
  const tree = ['Show hidden files', 'Expand all', 'Collapse all'];
  const editorPanes = [
    'Hide document panel',
    'Show Terminal',
    'Move Terminal to right',
    'Show Agents',
  ];
  const terminalSessions = ['New Terminal', 'Kill Terminal'];
  const editorActions = [...history, sidebar, ...tree, ...editorPanes];

  function menuForWindow(
    viewMenuWindow: OkDesktopWindowKind | 'home' | null,
    { terminalLive = false }: { terminalLive?: boolean } = {},
  ): MenuItemConstructorOptions[] {
    const deps = {
      ...makeDeps({
        noteWindow: viewMenuWindow === 'note',
        singleFileWindow: viewMenuWindow === 'lone-file',
        terminalCapable: viewMenuWindow !== 'home',
        onNavigateBack: vi.fn(),
        onNavigateForward: vi.fn(),
        ...buildViewMenuStateDeps(
          { ...createDefaultEditorViewMenuState(), canChangeShowHiddenFiles: true, terminalLive },
          vi.fn(),
        ),
      }),
      viewMenuWindow,
    };
    return buildMenuTemplate(deps);
  }

  function enabledItems(
    viewMenuWindow: OkDesktopWindowKind | 'home' | null,
    labels: readonly string[],
    terminalLive = false,
  ): string[] {
    const template = menuForWindow(viewMenuWindow, { terminalLive });
    return labels.filter((label) => {
      const item = findByLabel(template, label);
      return item !== undefined && item.visible !== false && item.enabled !== false;
    });
  }

  test.each<{
    window: OkDesktopWindowKind | 'home' | null;
    description: string;
    unavailable: string[];
  }>([
    { window: 'terminal', description: 'a standalone terminal', unavailable: editorActions },
    {
      window: null,
      description: 'slides or no focused window',
      unavailable: [...editorActions, ...terminalSessions],
    },
    {
      window: 'note',
      description: 'a note',
      unavailable: [sidebar, ...tree, ...editorPanes, ...terminalSessions],
    },
    {
      window: 'lone-file',
      description: 'a lone file',
      unavailable: [sidebar, ...tree],
    },
    {
      window: 'home',
      description: 'Home',
      unavailable: [
        ...tree,
        ...editorPanes.filter((label) => label !== 'Show Agents'),
        ...terminalSessions,
      ],
    },
  ])('disables unavailable items for $description', ({ window, unavailable }) => {
    expect(enabledItems(window, unavailable, true)).toEqual([]);
  });

  test('keeps terminal session actions available in a live terminal window', () => {
    expect(enabledItems('terminal', terminalSessions, true)).toEqual(terminalSessions);
  });

  test('keeps the shell sidebar, history and agents panel available on Home', () => {
    const shellActions = [sidebar, ...history, 'Show Agents'];
    expect(enabledItems('home', shellActions)).toEqual(shellActions);
  });

  test('keeps navigation available in a note window', () => {
    expect(enabledItems('note', history)).toEqual(history);
  });

  test('keeps navigation and the supported panes and terminal actions available in a lone file', () => {
    const actions = [
      ...history,
      'Hide document panel',
      'Show Terminal',
      'Move Terminal to right',
      ...terminalSessions,
    ];
    expect(enabledItems('lone-file', actions, true)).toEqual(actions);
  });

  test('keeps the supported controls available in an editor', () => {
    const actions = [...editorActions, ...terminalSessions];
    expect(enabledItems('main', actions, true)).toEqual(actions);
  });

  test('a main window opened to brain Settings has no editor or docked terminal commands', () => {
    const brainView = { kind: 'brain', brain: localBrainRef(1), name: 'Plans' } as const;
    const reports = new EditorViewMenuStateRegistry();
    const menuWindow = viewMenuWindowFor('main', brainView, reports.get(1).editorMenuEnabled);

    expect(enabledItems(menuWindow, [...editorActions, ...terminalSessions])).toEqual([]);
  });

  test('a replacement document offers editor commands only after its editor reports', () => {
    const reports = new EditorViewMenuStateRegistry();
    const webContents = new EventEmitter();
    const window = Object.assign(new EventEmitter(), { id: 1, webContents });
    const brainView = { kind: 'brain', brain: localBrainRef(1), name: 'Plans' } as const;
    const actions = [...editorActions, ...terminalSessions];
    let offered: string[] = [];
    const refreshMenu = () => {
      const state = reports.current(window.id);
      const menuWindow = viewMenuWindowFor('main', brainView, state.editorMenuEnabled);
      offered = enabledItems(menuWindow, actions, state.terminalLive);
    };
    const reportEditor = () => {
      reports.update(window.id, { editorMenuEnabled: true, terminalLive: true });
      refreshMenu();
    };
    reports.trackWindow(window, refreshMenu);
    reportEditor();
    reports.update(2, { editorMenuEnabled: true });
    expect(offered).toEqual(actions);

    const previous = reports.get(window.id);
    webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
    webContents.emit('did-navigate-in-page', {}, 'https://example.test/brain#notes', true, 1, 1);
    expect(offered).toEqual(actions);
    expect(reports.get(window.id)).toEqual(previous);

    webContents.emit('did-navigate', {}, 'https://example.test/brain#notes', 200, 'OK');
    expect(offered).toEqual([]);
    expect(reports.get(window.id)).toEqual({ ...previous, editorMenuEnabled: false });
    expect(reports.get(2).editorMenuEnabled).toBe(true);

    reportEditor();
    expect(offered).toEqual(actions);
  });

  test('keeps the unavailable lone-file sidebar and tree items visible and disabled', () => {
    const template = menuForWindow('lone-file');
    for (const label of [sidebar, ...tree]) {
      const item = findByLabel(template, label);
      expect(item?.visible).not.toBe(false);
      expect(item?.enabled).toBe(false);
    }
  });

  test('disables Show Agents in a lone-file window', () => {
    expect(findByLabel(menuForWindow('lone-file'), 'Show Agents')?.enabled).toBe(false);
  });
});

describe('the terminal items while a Home window is focused', () => {
  const homes = [
    ["This Mac's Home", { kind: 'home', place: { host: 'device' } }],
    ["a workspace's Home", { kind: 'home', place: workspace('ws_one'), name: 'Acme' }],
  ] satisfies ReadonlyArray<readonly [string, WindowView]>;

  function homeMenu(
    view: WindowView,
    {
      terminalCapable = true,
      reported = {},
    }: { terminalCapable?: boolean; reported?: Partial<EditorViewMenuStateSnapshot> } = {},
  ): { template: MenuItemConstructorOptions[]; sent: OkMenuAction[] } {
    const state = { ...createDefaultEditorViewMenuState(), ...reported };
    const sent: OkMenuAction[] = [];
    const template = buildMenuTemplate(
      makeDeps({
        terminalCapable,
        viewMenuWindow: viewMenuWindowFor('main', view, state.editorMenuEnabled),
        ...buildViewMenuStateDeps(state, (action) => sent.push(action)),
      }),
    );
    return { template, sent };
  }

  function choose(item: MenuItemConstructorOptions | undefined): void {
    (item?.click as (() => void) | undefined)?.();
  }

  test.each(homes)(
    'on %s, Show Terminal and New Terminal are offered and act on that window',
    (_where, view) => {
      const { template, sent } = homeMenu(view);
      const toggle = findByLabel(template, 'Show Terminal');
      const create = findByLabel(template, 'New Terminal');
      expect(toggle?.enabled).toBe(true);
      expect(create?.enabled).toBe(true);

      choose(toggle);
      choose(create);
      expect(sent).toEqual(['toggle-terminal', 'new-terminal']);
    },
  );

  test.each(homes)("on %s, the terminal toggle's shortcut is live", (_where, view) => {
    expect(findByLabel(homeMenu(view).template, 'Show Terminal')).toMatchObject({
      enabled: true,
      accelerator: 'CmdOrCtrl+J',
    });
  });

  test.each(homes)(
    'on %s, the toggle reads Hide Terminal once Home shows its terminal',
    (_where, view) => {
      const { template, sent } = homeMenu(view, { reported: { terminalVisible: true } });
      const hide = findByLabel(template, 'Hide Terminal');
      expect(hide?.enabled).toBe(true);
      expect(findByLabel(template, 'Show Terminal')).toBeUndefined();

      choose(hide);
      expect(sent).toEqual(['toggle-terminal']);
    },
  );

  test.each(homes)(
    'on %s, Kill Terminal is enabled only while a terminal is live',
    (_where, view) => {
      expect(findByLabel(homeMenu(view).template, 'Kill Terminal')?.enabled).toBe(false);

      const { template, sent } = homeMenu(view, { reported: { terminalLive: true } });
      const kill = findByLabel(template, 'Kill Terminal');
      expect(kill?.enabled).toBe(true);
      choose(kill);
      expect(sent).toEqual(['kill-terminal']);
    },
  );

  test.each(homes)(
    'on %s, Move Terminal is not offered, since Home cannot move its terminal',
    (_where, view) => {
      const { template } = homeMenu(view, { reported: { terminalLive: true } });
      expect(findByLabel(template, 'Show Terminal')?.enabled).toBe(true);
      expect(findByLabel(template, 'Move Terminal to right')?.enabled).toBe(false);
    },
  );

  test.each(homes)(
    'on %s with no terminal on this machine, the terminal items stay off',
    (_where, view) => {
      const { template } = homeMenu(view, {
        terminalCapable: false,
        reported: { terminalLive: true },
      });
      const offered = [
        'Show Terminal',
        'New Terminal',
        'New Terminal Window',
        'Kill Terminal',
      ].filter((label) => findByLabel(template, label)?.enabled !== false);
      expect(findByLabel(template, 'Show Agents')).toBeDefined();
      expect(offered).toEqual([]);
    },
  );
});

describe('buildMenuTemplate', () => {
  test('empty recents → "No recent projects" disabled placeholder', () => {
    const deps = makeDeps();
    const template = buildMenuTemplate(deps);
    const openRecent = findByLabel(template, 'Recent brain');
    expect(openRecent).toBeDefined();
    const sub = openRecent?.submenu as MenuItemConstructorOptions[] | undefined;
    expect(Array.isArray(sub)).toBe(true);
    expect(sub?.length).toBe(1);
    expect(sub?.[0]?.label).toBe('No recent brains');
    expect(sub?.[0]?.enabled).toBe(false);
  });

  test('clamps at 10 entries even when more are present', () => {
    const deps = makeDeps({
      getRecentBrains: () =>
        Array.from({ length: 15 }, (_, i) => ({ brain: localBrain(i + 1), name: `brain-${i}` })),
    });
    const template = buildMenuTemplate(deps);
    const openRecent = findByLabel(template, 'Recent brain');
    const sub = openRecent?.submenu as MenuItemConstructorOptions[] | undefined;
    expect(sub?.length).toBe(12);
    expect(sub?.[0]?.label).toBe('brain-0');
    expect(sub?.[9]?.label).toBe('brain-9');
    expect(sub?.[10]?.type).toBe('separator');
    expect(sub?.[11]?.label).toBe('Clear menu');
  });

  test('File → Open folder asks for a folder through onOpenFolder and shows no picker itself', () => {
    const onOpenFolder = vi.fn(() => {});
    const showOpenDialog = vi.fn(() =>
      Promise.resolve({ canceled: false, filePaths: ['/tmp/picked'] }),
    );
    const deps = makeDeps({
      onOpenFolder,
      dialog: { showOpenDialog } as unknown as MenuDeps['dialog'],
    });
    const template = buildMenuTemplate(deps);
    const openFolder = findByLabel(template, 'Open folder…');
    expect(openFolder?.enabled).toBe(true);
    (openFolder?.click as (() => void) | undefined)?.();
    expect(onOpenFolder).toHaveBeenCalledOnce();
    expect(showOpenDialog).not.toHaveBeenCalled();
  });

  test('File → Open folder is off when nothing can ask for a folder', () => {
    const template = buildMenuTemplate(makeDeps({}));
    expect(findByLabel(template, 'Open folder…')?.enabled).toBe(false);
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'on %s, New window follows New file and New folder in the File menu, takes Shift+Cmd+N, and opens a window',
    (platform) => {
      const onNewWindow = vi.fn(() => {});
      const template = buildMenuTemplateForPlatform(
        platform,
        makeDeps({ onNewFile: vi.fn(), onNewFolder: vi.fn(), onNewWindow }),
      );
      const fileMenu = template.find((item) => item.label === 'File');
      if (!Array.isArray(fileMenu?.submenu)) throw new Error('File submenu missing');
      const labels = fileMenu.submenu.map((item) => item.label);
      expect(labels.slice(0, 3)).toEqual(['New file', 'New folder', 'New window']);
      const newWindow = findByLabel(template, 'New window');
      expect(newWindow?.accelerator).toBe('CmdOrCtrl+Shift+N');
      expect(newWindow?.enabled).toBe(true);
      (newWindow?.click as (() => void) | undefined)?.();
      expect(onNewWindow).toHaveBeenCalledTimes(1);
    },
  );

  test('New folder keeps its menus and gives up its key', () => {
    const template = buildMenuTemplate(makeDeps({ onNewFolder: vi.fn(() => {}) }));
    const newFolder = findByLabel(template, 'New folder');
    expect(newFolder?.enabled).toBe(true);
    expect(newFolder?.accelerator).toBeUndefined();
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'on %s no two items in the application menu share a key',
    (platform) => {
      const accelerators: string[] = [];
      const collect = (items: readonly MenuItemConstructorOptions[]) => {
        for (const item of items) {
          if (typeof item.accelerator === 'string' && item.accelerator !== '')
            accelerators.push(item.accelerator);
          if (Array.isArray(item.submenu)) collect(item.submenu);
        }
      };
      collect(
        buildMenuTemplateForPlatform(
          platform,
          makeDeps({ onNewFile: vi.fn(), onNewFolder: vi.fn(), onNewWindow: vi.fn() }),
        ),
      );
      expect(accelerators).toContain('CmdOrCtrl+Shift+N');
      const shared = accelerators.filter((key, index) => accelerators.indexOf(key) !== index);
      expect(shared).toEqual([]);
    },
  );

  test('the Recent brain submenu lists the brains windows reported, and choosing one or Clear menu acts by identity', () => {
    const openRecentBrain = vi.fn();
    const clearRecentBrains = vi.fn();
    const template = buildMenuTemplate(
      makeDeps({
        getRecentBrains: () => [
          { brain: cloudBrain(1), name: 'Team Wiki' },
          { brain: localBrain(2), name: 'Plans' },
        ],
        openRecentBrain,
        clearRecentBrains,
      }),
    );
    const sub = findByLabel(template, 'Recent brain')?.submenu as MenuItemConstructorOptions[];
    expect(sub.map((item) => item.label)).toEqual(['Team Wiki', 'Plans', undefined, 'Clear menu']);
    (sub[1]?.click as (() => void) | undefined)?.();
    expect(openRecentBrain).toHaveBeenCalledWith(localBrain(2));
    (sub[3]?.click as (() => void) | undefined)?.();
    expect(clearRecentBrains).toHaveBeenCalledTimes(1);
  });

  test('the Dock menu offers New window', () => {
    const onNewWindow = vi.fn();
    const [item, ...rest] = buildDockMenuTemplate({ onNewWindow });
    expect(rest).toEqual([]);
    expect(item?.label).toBe('New window');
    (item?.click as (() => void) | undefined)?.();
    expect(onNewWindow).toHaveBeenCalledTimes(1);
  });

  test("the Windows taskbar's New window task starts this app with the New Window argument", () => {
    expect(buildWindowsTaskbarTasks({ execPath: 'C:\\Apps\\OpenKnowledge.exe' })).toEqual([
      {
        program: 'C:\\Apps\\OpenKnowledge.exe',
        arguments: NEW_WINDOW_ARGUMENT,
        title: 'New window',
        description: 'New window',
        iconPath: 'C:\\Apps\\OpenKnowledge.exe',
        iconIndex: 0,
      },
    ]);
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'a lone-file window on %s offers no Open in New Window, and keeps Settings',
    (platform) => {
      const onOpenInNewWindow = vi.fn(() => {});
      const openSettings = vi.fn(() => {});
      const lonePlatformTemplate = (singleFileWindow: boolean) =>
        buildMenuTemplateForPlatform(
          platform,
          makeDeps({
            singleFileWindow,
            onOpenInNewWindow,
            openSettings,
            activeTarget: { kind: 'doc', identifier: storedDocumentPath('todo.md') },
          }),
        );

      const brain = lonePlatformTemplate(false);
      expect(findByLabel(brain, 'Open in New Window')?.enabled).toBe(true);

      const loneFile = lonePlatformTemplate(true);
      expect(findByLabel(loneFile, 'Open in New Window')).toBeUndefined();
      const settings = findByLabel(loneFile, 'Settings…');
      expect(settings?.enabled).not.toBe(false);
      expect(settings?.accelerator).toBe('CmdOrCtrl+,');
      (settings?.click as (() => void) | undefined)?.();
      expect(openSettings).toHaveBeenCalledTimes(1);
    },
  );

  test('"New Project…" label no longer appears in any submenu', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'New Brain…')).toBeUndefined();
  });

  test('top-level menus include File / Edit / View / Terminal / Window / Help', () => {
    const template = buildMenuTemplate(makeDeps());
    const topLabels = template.map((t) => t.label);
    expect(topLabels).toContain('File');
    expect(topLabels).toContain('Edit');
    expect(topLabels).toContain('View');
    expect(topLabels).toContain('Terminal');
    expect(topLabels).toContain('Window');
    expect(topLabels).toContain('Help');
  });

  describe('View → Reload / Force Reload always; Toggle Developer Tools gated', () => {
    function viewRoles(deps: MenuDeps): Array<string | undefined> {
      const template = buildMenuTemplate(deps);
      const view = template.find((t) => t.label === 'View');
      const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
      return sub?.map((item) => item.role) ?? [];
    }

    test.each([
      ['Reload', 'CmdOrCtrl+R', 'reload'],
      ['Force Reload', 'Shift+CmdOrCtrl+R', 'reload-ignoring-cache'],
    ] as const)(
      '%s keeps its shortcut and asks main for that reload, so a held unload can repeat it',
      (label, accelerator, reload) => {
        const onReload = vi.fn();
        const item = findByLabel(buildMenuTemplate(makeDeps({ onReload })), label);

        expect(item?.accelerator).toBe(accelerator);
        (item?.click as (() => void) | undefined)?.();
        expect(onReload).toHaveBeenCalledExactlyOnceWith(reload);
      },
    );

    test('Reload and Force Reload are disabled when nothing in main can carry out the reload', () => {
      const template = buildMenuTemplate(makeDeps());

      expect(findByLabel(template, 'Reload')?.enabled).toBe(false);
      expect(findByLabel(template, 'Force Reload')?.enabled).toBe(false);
    });

    test('showDevToolsMenu: true exposes Reload / Force Reload / DevTools (dev + beta channel)', () => {
      const deps = makeDeps({ showDevToolsMenu: true });
      const roles = viewRoles(deps);
      expect(findByLabel(buildMenuTemplate(deps), 'Reload')).toBeDefined();
      expect(findByLabel(buildMenuTemplate(deps), 'Force Reload')).toBeDefined();
      expect(roles).toContain('toggleDevTools');
      for (const zoom of ['Actual Size', 'Zoom In', 'Zoom Out'])
        expect(findByLabel(buildMenuTemplate(deps), zoom)).toBeDefined();
      expect(roles).toContain('togglefullscreen');
    });

    test('showDevToolsMenu: false keeps Reload / Force Reload, hides only DevTools (stable channel)', () => {
      const deps = makeDeps({ showDevToolsMenu: false });
      const roles = viewRoles(deps);
      expect(findByLabel(buildMenuTemplate(deps), 'Reload')).toBeDefined();
      expect(findByLabel(buildMenuTemplate(deps), 'Force Reload')).toBeDefined();
      expect(roles).not.toContain('toggleDevTools');
      for (const zoom of ['Actual Size', 'Zoom In', 'Zoom Out'])
        expect(findByLabel(buildMenuTemplate(deps), zoom)).toBeDefined();
      expect(roles).toContain('togglefullscreen');
    });
  });

  describe('View → Simulate Offline', () => {
    test('is absent unless the build offers it', () => {
      expect(findByLabel(buildMenuTemplate(makeDeps()), 'Simulate Offline')).toBeUndefined();
    });

    test('is a checkbox that reflects the current state and toggles it', () => {
      const onToggleSimulateOffline = vi.fn(() => {});
      const item = findByLabel(
        buildMenuTemplate(makeDeps({ simulateOfflineChecked: true, onToggleSimulateOffline })),
        'Simulate Offline',
      );

      expect(item).toMatchObject({ id: 'simulate-offline', type: 'checkbox', checked: true });
      const click = item?.click as (() => void) | undefined;
      click?.();
      expect(onToggleSimulateOffline).toHaveBeenCalledTimes(1);
    });
  });

  test('does not render Desktop command-line tools install/uninstall menu items', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Install Command-Line Tools…')).toBeUndefined();
    expect(findByLabel(template, 'Uninstall Command-Line Tools')).toBeUndefined();
  });

  describe('Settings… menu item (US-010 / FR-1 / D54)', () => {
    const isMac = process.platform === 'darwin';

    test('Settings… is rendered with the CmdOrCtrl+, accelerator', () => {
      const deps = makeDeps({ openSettings: vi.fn(() => {}) });
      const template = buildMenuTemplate(deps);
      const settings = findByLabel(template, 'Settings…');
      expect(settings).toBeDefined();
      expect(settings?.accelerator).toBe('CmdOrCtrl+,');
    });

    test('Settings… click dispatches deps.openSettings()', () => {
      const openSettings = vi.fn(() => {});
      const deps = makeDeps({ openSettings });
      const template = buildMenuTemplate(deps);
      const settings = findByLabel(template, 'Settings…');
      (settings?.click as (() => void) | undefined)?.();
      expect(openSettings).toHaveBeenCalledTimes(1);
    });

    test('Settings… click is a safe no-op when openSettings dep is omitted', () => {
      const deps = makeDeps();
      const template = buildMenuTemplate(deps);
      const settings = findByLabel(template, 'Settings…');
      expect(() => (settings?.click as (() => void) | undefined)?.()).not.toThrow();
    });

    if (isMac) {
      test('macOS: Settings… lives in the App menu, between About and the services separator', () => {
        const deps = makeDeps({ openSettings: vi.fn(() => {}) });
        const template = buildMenuTemplate(deps);
        const appMenu = template.find((t) => t.label === deps.appName);
        expect(appMenu).toBeDefined();
        const sub = appMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('App submenu missing on macOS');
        const aboutIdx = sub.findIndex((i) => i.role === 'about');
        const settingsIdx = sub.findIndex((i) => i.label === 'Settings…');
        const servicesIdx = sub.findIndex((i) => i.role === 'services');
        expect(aboutIdx).toBeGreaterThanOrEqual(0);
        expect(settingsIdx).toBeGreaterThan(aboutIdx);
        expect(settingsIdx).toBeLessThan(servicesIdx);
      });

      test('macOS: Settings… does NOT appear in the File submenu', () => {
        const deps = makeDeps({ openSettings: vi.fn(() => {}) });
        const template = buildMenuTemplate(deps);
        const fileMenu = template.find((t) => t.label === 'File');
        const sub = fileMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('File submenu missing');
        const settingsInFile = sub.find((i) => i.label === 'Settings…');
        expect(settingsInFile).toBeUndefined();
      });
    } else {
      test('Windows/Linux: Settings… lives in the File submenu, above the trailing close/quit row', () => {
        const deps = makeDeps({ openSettings: vi.fn(() => {}) });
        const template = buildMenuTemplate(deps);
        const fileMenu = template.find((t) => t.label === 'File');
        const sub = fileMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('File submenu missing');
        const settingsIdx = sub.findIndex((i) => i.label === 'Settings…');
        const trailingRoleIdx = sub.findIndex((i) => i.role === 'close' || i.role === 'quit');
        expect(settingsIdx).toBeGreaterThanOrEqual(0);
        expect(settingsIdx).toBeLessThan(trailingRoleIdx);
      });
    }
  });

  describe('Check for updates… menu item', () => {
    const isMac = process.platform === 'darwin';

    test('omitted entirely when onCheckForUpdates dep is undefined (dev mode / boot failure)', () => {
      const deps = makeDeps();
      const template = buildMenuTemplate(deps);
      expect(findByLabel(template, 'Check for updates…')).toBeUndefined();
    });

    if (isMac) {
      test('macOS: appears in App menu between About and Settings…', () => {
        const onCheckForUpdates = vi.fn(() => {});
        const deps = makeDeps({ onCheckForUpdates, openSettings: vi.fn(() => {}) });
        const template = buildMenuTemplate(deps);
        const appMenu = template.find((t) => t.label === deps.appName);
        const sub = appMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('App submenu missing');
        const aboutIdx = sub.findIndex((i) => i.role === 'about');
        const checkIdx = sub.findIndex((i) => i.label === 'Check for updates…');
        const settingsIdx = sub.findIndex((i) => i.label === 'Settings…');
        expect(aboutIdx).toBeGreaterThanOrEqual(0);
        expect(checkIdx).toBeGreaterThan(aboutIdx);
        expect(settingsIdx).toBeGreaterThan(checkIdx);
      });

      test('macOS: NOT in the Help menu — exactly one entry, in the App menu', () => {
        const onCheckForUpdates = vi.fn(() => {});
        const deps = makeDeps({ onCheckForUpdates });
        const template = buildMenuTemplate(deps);
        const helpMenu = template.find((t) => t.label === 'Help');
        const sub = helpMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('Help submenu missing');
        expect(sub.find((i) => i.label === 'Check for updates…')).toBeUndefined();
      });
    } else {
      test('non-mac: appears in Help menu only (no App menu on these platforms)', () => {
        const onCheckForUpdates = vi.fn(() => {});
        const deps = makeDeps({ onCheckForUpdates });
        const template = buildMenuTemplate(deps);
        const helpMenu = template.find((t) => t.label === 'Help');
        const sub = helpMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('Help submenu missing');
        expect(sub.find((i) => i.label === 'Check for updates…')).toBeDefined();
      });
    }

    test('click dispatches deps.onCheckForUpdates()', () => {
      const onCheckForUpdates = vi.fn(() => {});
      const deps = makeDeps({ onCheckForUpdates });
      const template = buildMenuTemplate(deps);
      const item = findByLabel(template, 'Check for updates…');
      if (!item || typeof item.click !== 'function')
        throw new Error('Check for updates… click missing');
      (item.click as () => void)();
      expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
    });
  });

  describe('Report a bug… menu item', () => {
    test('always renders in the Help menu, even without the dep wired', () => {
      const template = buildMenuTemplate(makeDeps());
      const helpMenu = template.find((t) => t.label === 'Help');
      const sub = helpMenu?.submenu as MenuItemConstructorOptions[] | undefined;
      if (!sub) throw new Error('Help submenu missing');
      expect(sub.find((i) => i.label === 'Report a bug…')).toBeDefined();
    });

    test('click dispatches deps.onReportBug()', () => {
      const onReportBug = vi.fn(() => {});
      const deps = makeDeps({ onReportBug });
      const template = buildMenuTemplate(deps);
      const item = findByLabel(template, 'Report a bug…');
      if (!item || typeof item.click !== 'function') throw new Error('Report a bug… click missing');
      (item.click as () => void)();
      expect(onReportBug).toHaveBeenCalledTimes(1);
    });
  });

  describe('Send feedback… menu item', () => {
    test('always renders in the Help menu, even without the dep wired', () => {
      const template = buildMenuTemplate(makeDeps());
      const helpMenu = template.find((t) => t.label === 'Help');
      const sub = helpMenu?.submenu as MenuItemConstructorOptions[] | undefined;
      if (!sub) throw new Error('Help submenu missing');
      expect(sub.find((i) => i.label === 'Send feedback…')).toBeDefined();
    });

    test('click dispatches deps.onSendFeedback()', () => {
      const onSendFeedback = vi.fn(() => {});
      const onReportBug = vi.fn(() => {});
      const deps = makeDeps({ onSendFeedback, onReportBug });
      const template = buildMenuTemplate(deps);
      const item = findByLabel(template, 'Send feedback…');
      if (!item || typeof item.click !== 'function') {
        throw new Error('Send feedback… click missing');
      }
      (item.click as () => void)();
      expect(onSendFeedback).toHaveBeenCalledTimes(1);
      expect(onReportBug).not.toHaveBeenCalled();
    });
  });

  describe('Help resource links', () => {
    function helpSubmenu(platform: NodeJS.Platform, deps: MenuDeps): MenuItemConstructorOptions[] {
      const template = buildMenuTemplateForPlatform(platform, deps);
      const sub = template.find((t) => t.label === 'Help')?.submenu;
      if (!Array.isArray(sub)) throw new Error('Help submenu missing');
      return sub;
    }

    test('Documentation and Discord follow GitHub, ahead of the bug and feedback rows', () => {
      const labels = helpSubmenu('darwin', makeDeps())
        .map((item) => item.label)
        .filter((label) => label !== undefined);
      expect(labels.slice(0, 5)).toEqual([
        'OpenKnowledge on GitHub',
        'Documentation',
        'Join us on Discord',
        'Report a bug…',
        'Send feedback…',
      ]);
    });

    test.each([
      ['Documentation', 'https://openknowledge.com/docs'],
      ['Join us on Discord', 'https://discord.gg/VRKk2EaGHN'],
    ])('%s opens %s externally', (label, url) => {
      const openExternalUrl = vi.fn(() => {});
      const item = helpSubmenu('darwin', makeDeps({ openExternalUrl })).find(
        (i) => i.label === label,
      );
      if (!item || typeof item.click !== 'function') throw new Error(`${label} click missing`);
      (item.click as () => void)();
      expect(openExternalUrl).toHaveBeenCalledWith(url);
    });

    test.each([
      ['win32', 'About OpenKnowledge'],
      ['linux', 'About'],
    ] as const)('%s ends the Help menu with a separated About entry', (platform, label) => {
      const sub = helpSubmenu(platform, makeDeps({ onCheckForUpdates: vi.fn(() => {}) }));
      expect(sub.at(-1)).toMatchObject({ role: 'about', label });
      expect(sub.at(-2)?.type).toBe('separator');
    });

    test('macOS keeps About in the App menu only', () => {
      const deps = makeDeps();
      const template = buildMenuTemplateForPlatform('darwin', deps);
      const help = template.find((t) => t.label === 'Help')?.submenu;
      const appMenu = template.find((t) => t.label === deps.appName)?.submenu;
      if (!Array.isArray(help) || !Array.isArray(appMenu)) throw new Error('menus missing');
      expect(help.some((i) => i.role === 'about')).toBe(false);
      expect(appMenu.some((i) => i.role === 'about')).toBe(true);
    });
  });

  describe('Uninstall OpenKnowledge… menu item', () => {
    test('omitted entirely when onUninstall dep is undefined', () => {
      const template = buildMenuTemplate(makeDeps());
      expect(findByLabel(template, 'Uninstall OpenKnowledge…')).toBeUndefined();
    });

    if (process.platform === 'darwin') {
      test('macOS: appears in the App menu before Quit when wired', () => {
        const onUninstall = vi.fn(() => {});
        const deps = makeDeps({ onUninstall });
        const template = buildMenuTemplate(deps);
        const appMenu = template.find((t) => t.label === deps.appName);
        const sub = appMenu?.submenu as MenuItemConstructorOptions[] | undefined;
        if (!sub) throw new Error('App submenu missing');
        const uninstallIdx = sub.findIndex((i) => i.label === 'Uninstall OpenKnowledge…');
        const quitIdx = sub.findIndex((i) => i.role === 'quit');
        expect(uninstallIdx).toBeGreaterThanOrEqual(0);
        expect(uninstallIdx).toBeLessThan(quitIdx);
      });
    }

    test('click dispatches deps.onUninstall()', () => {
      const onUninstall = vi.fn(() => {});
      const item = findByLabel(
        buildMenuTemplate(makeDeps({ onUninstall })),
        'Uninstall OpenKnowledge…',
      );
      if (process.platform !== 'darwin') {
        expect(item).toBeUndefined();
        return;
      }
      if (!item || typeof item.click !== 'function') throw new Error('uninstall click missing');
      (item.click as () => void)();
      expect(onUninstall).toHaveBeenCalledTimes(1);
    });
  });

  const closeShortcutPlatforms: NodeJS.Platform[] = ['darwin', 'win32', 'linux'];
  test.each(closeShortcutPlatforms)('CmdOrCtrl+W belongs only to Close tab on %s', (platform) => {
    const template = buildMenuTemplateForPlatform(
      platform,
      makeDeps({ onCloseActiveTabOrWindow: () => {} }),
    );
    const closeTab = findByLabel(template, 'Close tab');
    expect(closeTab).toMatchObject({ accelerator: 'CmdOrCtrl+W', enabled: true });

    const pending = [...template];
    const owners: MenuItemConstructorOptions[] = [];
    for (let item = pending.shift(); item !== undefined; item = pending.shift()) {
      const ownsShortcut =
        item.accelerator === 'CmdOrCtrl+W' ||
        (item.role === 'close' && item.accelerator === undefined);
      if (item.registerAccelerator !== false && ownsShortcut) owners.push(item);
      if (Array.isArray(item.submenu)) pending.push(...item.submenu);
    }
    expect(owners).toEqual([closeTab]);
  });

  test('File close item follows the current test host branch', () => {
    const template = buildMenuTemplate(makeDeps());
    const file = findByLabel(template, 'File');
    const fileSub = file?.submenu as MenuItemConstructorOptions[] | undefined;
    const last = fileSub?.[fileSub.length - 1];
    expect(last).toBeDefined();
    if (process.platform === 'darwin') {
      expect(last?.label).toBe('Close tab');
      expect(last?.accelerator).toBe('CmdOrCtrl+W');
      expect(last?.role).toBeUndefined();
    } else {
      expect(last?.role).toBe('quit');
    }

    const windowMenu = findByLabel(template, 'Window');
    const windowSub = windowMenu?.submenu as MenuItemConstructorOptions[] | undefined;
    const roles = windowSub?.map((i) => i.role).filter(Boolean) ?? [];
    const hasZoom = roles.includes('zoom');
    const hasClose = roles.includes('close');
    const hasFront = roles.includes('front');
    const isMacBranch = hasZoom && hasFront;
    const isOtherBranch = hasClose && !hasZoom;
    expect(isMacBranch || isOtherBranch).toBe(true);
    expect(roles).toContain('minimize');
  });

  test.each(closeShortcutPlatforms)(
    'Close tab click dispatches deps.onCloseActiveTabOrWindow on %s',
    (platform) => {
      const onCloseActiveTabOrWindow = vi.fn(() => {});
      const template = buildMenuTemplateForPlatform(
        platform,
        makeDeps({ onCloseActiveTabOrWindow }),
      );
      const closeTab = findByLabel(template, 'Close tab');
      expect(closeTab?.enabled).toBe(true);
      (closeTab?.click as (() => void) | undefined)?.();
      expect(onCloseActiveTabOrWindow).toHaveBeenCalledTimes(1);
    },
  );
});

describe('buildMenuTemplate — File menu state-aware items (US-020 / FR16 + FR19)', () => {
  test('New file renders with Cmd+N accelerator (FR19 — was unbound today)', () => {
    const template = buildMenuTemplate(makeDeps({ onNewFile: vi.fn(() => {}) }));
    const newFile = findByLabel(template, 'New file');
    expect(newFile).toBeDefined();
    expect(newFile?.accelerator).toBe('CmdOrCtrl+N');
  });

  test('Move to Trash renders with Cmd+Delete accelerator (FR19 — matches Finder + VSCode)', () => {
    const template = buildMenuTemplate(makeDeps({ onMoveToTrash: vi.fn(() => {}) }));
    const moveToTrash = findByLabel(template, TRASH_LABEL);
    expect(moveToTrash).toBeDefined();
    expect(moveToTrash?.accelerator).toBe('CmdOrCtrl+Delete');
  });

  test.each(['darwin', 'win32', 'linux'] as const)(
    'a single-file window on %s shows no Move to Trash',
    (platform) => {
      const deps = (singleFileWindow: boolean) =>
        makeDeps({
          singleFileWindow,
          onMoveToTrash: vi.fn(() => {}),
          fileOps: ALL_FILE_OPS_CAPABILITIES,
          activeTarget: { kind: 'doc', identifier: storedDocumentPath('todo.md') },
        });
      expect(
        findByLabel(buildMenuTemplateForPlatform(platform, deps(false)), 'Move to Trash'),
      ).toMatchObject({ accelerator: 'CmdOrCtrl+Delete' });
      expect(
        findByLabel(buildMenuTemplateForPlatform(platform, deps(true)), 'Move to Trash'),
      ).toBeUndefined();
    },
  );

  test('Move to Trash keeps its label on Windows', () => {
    const template = buildMenuTemplateForPlatform(
      'win32',
      makeDeps({ onMoveToTrash: vi.fn(() => {}) }),
    );
    expect(findByLabel(template, 'Move to Trash')).toBeDefined();
    expect(findByLabel(template, 'Move to Recycle Bin')).toBeUndefined();
  });

  test('Duplicate renders with Cmd+D accelerator', () => {
    const template = buildMenuTemplate(makeDeps({ onDuplicate: vi.fn(() => {}) }));
    const duplicate = findByLabel(template, 'Duplicate');
    expect(duplicate).toBeDefined();
    expect(duplicate?.accelerator).toBe('CmdOrCtrl+D');
  });

  test('Rename + Duplicate + Move to Trash DISABLED in project scope (activeTarget.kind = null)', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: null },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'Rename')?.enabled).toBe(false);
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(false);
    expect(findByLabel(template, TRASH_LABEL)?.enabled).toBe(false);
  });

  test('Rename + Duplicate + Move to Trash ENABLED in doc scope (activeTarget.kind = "doc")', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'Rename')?.enabled).toBe(true);
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(true);
    expect(findByLabel(template, TRASH_LABEL)?.enabled).toBe(true);
  });

  test('Duplicate follows the server operation capability', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
        storeOwnsDocIdentity: true,
        fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
      }),
    );
    const duplicate = findByLabel(template, 'Duplicate');
    expect(duplicate).toBeDefined();
    expect(duplicate?.enabled).toBe(false);
    expect(duplicate?.visible).toBeUndefined();
    expect(findByLabel(template, 'Rename')?.enabled).toBe(true);
    expect(findByLabel(template, TRASH_LABEL)?.enabled).toBe(true);
  });

  test('Duplicate stays enabled on a store-backed server that offers the operation', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
        storeOwnsDocIdentity: true,
        fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: true, upload: false },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(true);
  });

  test('Rename + Duplicate + Move to Trash ENABLED in folder scope (activeTarget.kind = "folder")', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'folder', identifier: 'specs/2026' },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'Rename')?.enabled).toBe(true);
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(true);
    expect(findByLabel(template, TRASH_LABEL)?.enabled).toBe(true);
  });

  test('asset scope enables Rename + Duplicate + Move to Trash but disables Open with AI', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'asset', identifier: 'media/diagram.png' },
        onRename: vi.fn(() => {}),
        onDuplicate: vi.fn(() => {}),
        onMoveToTrash: vi.fn(() => {}),
        onSendToAi: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'Rename')?.enabled).toBe(true);
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(true);
    expect(findByLabel(template, TRASH_LABEL)?.enabled).toBe(true);
    expect(findByLabel(template, 'Open with AI')?.enabled).toBe(false);
  });

  test('Duplicate on an asset follows assetDuplicate, not duplicate', () => {
    const duplicateEnabled = (
      kind: 'asset' | 'doc',
      fileOps: typeof ALL_FILE_OPS_CAPABILITIES,
    ): boolean | undefined =>
      findByLabel(
        buildMenuTemplate(
          makeDeps({
            activeTarget: { kind, identifier: kind === 'asset' ? 'media/diagram.png' : 'notes/a' },
            fileOps,
            onDuplicate: vi.fn(() => {}),
          }),
        ),
        'Duplicate',
      )?.enabled;
    const withoutAssetDuplicate = { ...ALL_FILE_OPS_CAPABILITIES, assetDuplicate: false };
    const assetDuplicateOnly = { ...ALL_FILE_OPS_CAPABILITIES, duplicate: false };
    expect(duplicateEnabled('asset', withoutAssetDuplicate)).toBe(false);
    expect(duplicateEnabled('doc', withoutAssetDuplicate)).toBe(true);
    expect(duplicateEnabled('asset', assetDuplicateOnly)).toBe(true);
    expect(duplicateEnabled('doc', assetDuplicateOnly)).toBe(false);
  });

  test('Rename and Move to Trash on an asset follow assetRename and assetDelete, not rename and delete', () => {
    const enabled = (
      label: string,
      kind: 'asset' | 'doc',
      fileOps: typeof ALL_FILE_OPS_CAPABILITIES,
    ): boolean | undefined =>
      findByLabel(
        buildMenuTemplate(
          makeDeps({
            activeTarget: { kind, identifier: kind === 'asset' ? 'media/diagram.png' : 'notes/a' },
            fileOps,
            onRename: vi.fn(() => {}),
            onMoveToTrash: vi.fn(() => {}),
          }),
        ),
        label,
      )?.enabled;
    const withoutAssetGrants = {
      ...ALL_FILE_OPS_CAPABILITIES,
      assetRename: false,
      assetDelete: false,
    };
    const assetGrantsOnly = { ...ALL_FILE_OPS_CAPABILITIES, rename: false, delete: false };
    for (const label of ['Rename', TRASH_LABEL] as const) {
      expect({ label, enabled: enabled(label, 'asset', withoutAssetGrants) }).toEqual({
        label,
        enabled: false,
      });
      expect({ label, enabled: enabled(label, 'doc', withoutAssetGrants) }).toEqual({
        label,
        enabled: true,
      });
      expect({ label, enabled: enabled(label, 'asset', assetGrantsOnly) }).toEqual({
        label,
        enabled: true,
      });
      expect({ label, enabled: enabled(label, 'doc', assetGrantsOnly) }).toEqual({
        label,
        enabled: false,
      });
    }
  });

  test("the menu enables asset Duplicate from a window's registered capabilities, defaulting to granted", () => {
    const WIN_GRANTED = 1;
    const WIN_REFUSED = 2;
    const WIN_SILENT = 3;
    const capabilities = new EditorServerCapabilitiesRegistry();
    capabilities.update(WIN_GRANTED, {
      storeOwnsDocIdentity: false,
      fileOps: { ...ALL_FILE_OPS_CAPABILITIES, assetDuplicate: true },
    });
    capabilities.update(WIN_REFUSED, {
      storeOwnsDocIdentity: false,
      fileOps: { ...ALL_FILE_OPS_CAPABILITIES, duplicate: true, assetDuplicate: false },
    });
    const duplicateEnabledWhenFocused = (windowId: number): boolean | undefined => {
      const snapshot = capabilities.current(windowId);
      return findByLabel(
        buildMenuTemplate(
          makeDeps({
            activeTarget: { kind: 'asset', identifier: 'media/diagram.png' },
            storeOwnsDocIdentity: snapshot.storeOwnsDocIdentity,
            fileOps: snapshot.fileOps,
            onDuplicate: vi.fn(() => {}),
          }),
        ),
        'Duplicate',
      )?.enabled;
    };

    expect(duplicateEnabledWhenFocused(WIN_GRANTED)).toBe(true);
    expect(duplicateEnabledWhenFocused(WIN_REFUSED)).toBe(false);
    expect(duplicateEnabledWhenFocused(WIN_GRANTED)).toBe(true);
    expect(duplicateEnabledWhenFocused(WIN_SILENT)).toBe(true);
  });

  test('Rename DISABLED when activeTarget is undefined (deps missing — unit-test default)', () => {
    const template = buildMenuTemplate(makeDeps({ onRename: vi.fn(() => {}) }));
    expect(findByLabel(template, 'Rename')?.enabled).toBe(false);
  });

  test('Creation cluster + Reveal/Send-to-AI/CopyPath always ENABLED when deps provided', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: null },
        onNewFile: vi.fn(() => {}),
        onNewFolder: vi.fn(() => {}),
        onRevealInFinder: vi.fn(() => {}),
        onSendToAi: vi.fn(() => {}),
        onCopyFullPath: vi.fn(() => {}),
        onCopyRelativePath: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, 'New file')?.enabled).toBe(true);
    expect(findByLabel(template, 'New folder')?.enabled).toBe(true);
    expect(findByLabel(template, REVEAL_LABEL)?.enabled).toBe(true);
    expect(findByLabel(template, 'Open with AI')?.enabled).toBe(true);
    expect(findByLabel(template, 'Copy path')?.enabled).toBe(true);
  });

  test('Items DISABLED when their handler dep is undefined (unit-test default = unwired)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'New file')?.enabled).toBe(false);
    expect(findByLabel(template, 'New folder')?.enabled).toBe(false);
    expect(findByLabel(template, 'Duplicate')?.enabled).toBe(false);
    expect(findByLabel(template, REVEAL_LABEL)?.enabled).toBe(false);
    expect(findByLabel(template, 'Open with AI')?.enabled).toBe(false);
    expect(findByLabel(template, 'Copy path')?.enabled).toBe(false);
    if (process.platform === 'darwin') {
      expect(findByLabel(template, 'Close tab')?.enabled).toBe(false);
    }
  });

  test('Copy path submenu renders Full path + Relative path (FR9 parity with sidebar)', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onCopyFullPath: vi.fn(() => {}),
        onCopyRelativePath: vi.fn(() => {}),
      }),
    );
    const copyPath = findByLabel(template, 'Copy path');
    expect(copyPath).toBeDefined();
    const sub = copyPath?.submenu as MenuItemConstructorOptions[] | undefined;
    expect(sub?.[0]?.label).toBe('Full path');
    expect(sub?.[1]?.label).toBe('Relative path');
  });

  test('click handlers dispatch to deps (e.g. New file → onNewFile)', () => {
    const onNewFile = vi.fn(() => {});
    const onDuplicate = vi.fn(() => {});
    const onMoveToTrash = vi.fn(() => {});
    const onCopyFullPath = vi.fn(() => {});
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('a.md') },
        onNewFile,
        onDuplicate,
        onMoveToTrash,
        onCopyFullPath,
      }),
    );
    (findByLabel(template, 'New file')?.click as (() => void) | undefined)?.();
    expect(onNewFile).toHaveBeenCalledTimes(1);
    (findByLabel(template, 'Duplicate')?.click as (() => void) | undefined)?.();
    expect(onDuplicate).toHaveBeenCalledTimes(1);
    (findByLabel(template, TRASH_LABEL)?.click as (() => void) | undefined)?.();
    expect(onMoveToTrash).toHaveBeenCalledTimes(1);
    (findByLabel(template, 'Full path')?.click as (() => void) | undefined)?.();
    expect(onCopyFullPath).toHaveBeenCalledTimes(1);
  });
});

describe('buildMenuTemplate — File menu for a person who can only view the project', () => {
  const FILE_CHANGING_LABELS = ['New file', 'New folder', 'Rename', 'Duplicate', TRASH_LABEL];
  const docDeps = (canEdit: boolean) =>
    makeDeps({
      activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
      canEdit,
      onNewFile: vi.fn(() => {}),
      onNewFolder: vi.fn(() => {}),
      onRename: vi.fn(() => {}),
      onDuplicate: vi.fn(() => {}),
      onMoveToTrash: vi.fn(() => {}),
    });

  test.each(FILE_CHANGING_LABELS)('%s cannot be chosen by a Project Viewer', (label) => {
    expect(findByLabel(buildMenuTemplate(docDeps(false)), label)?.enabled).toBe(false);
  });

  test.each(FILE_CHANGING_LABELS)('%s can be chosen by a Project Editor', (label) => {
    expect(findByLabel(buildMenuTemplate(docDeps(true)), label)?.enabled).toBe(true);
  });
});

describe('buildMenuTemplate — New project… menu item', () => {
  test('renders enabled when onNewProject dep is provided', () => {
    const template = buildMenuTemplate(makeDeps({ onNewProject: vi.fn(() => {}) }));
    const item = findByLabel(template, 'New brain…');
    expect(item).toBeDefined();
    expect(item?.enabled).toBe(true);
  });

  test('DISABLED when onNewProject dep is omitted (unit-test default = unwired)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'New brain…')?.enabled).toBe(false);
  });

  test('enabled regardless of activeTarget scope (project-scope-independent)', () => {
    const template = buildMenuTemplate(
      makeDeps({ activeTarget: { kind: null }, onNewProject: vi.fn(() => {}) }),
    );
    expect(findByLabel(template, 'New brain…')?.enabled).toBe(true);
  });

  test('click dispatches deps.onNewProject()', () => {
    const onNewBrain = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onNewProject: onNewBrain }));
    const item = findByLabel(template, 'New brain…');
    (item?.click as (() => void) | undefined)?.();
    expect(onNewBrain).toHaveBeenCalledTimes(1);
  });

  test('click is a safe no-op when onNewProject dep is omitted', () => {
    const template = buildMenuTemplate(makeDeps());
    const item = findByLabel(template, 'New brain…');
    expect(() => (item?.click as (() => void) | undefined)?.()).not.toThrow();
  });

  test('the brain section follows New window: Recent brain, New brain, then Open folder', () => {
    const template = buildMenuTemplate(
      makeDeps({ onNewProject: vi.fn(() => {}), onNewWindow: vi.fn(() => {}) }),
    );
    const fileMenu = template.find((t) => t.label === 'File');
    const sub = fileMenu?.submenu as MenuItemConstructorOptions[] | undefined;
    if (!sub) throw new Error('File submenu missing');
    const idx = (label: string) => sub.findIndex((i) => i.label === label);
    const newWindowIdx = idx('New window');
    const recentIdx = idx('Recent brain');
    const newBrainIdx = idx('New brain…');
    const openFolderIdx = idx('Open folder…');
    const duplicateIdx = idx('Duplicate');
    expect(newWindowIdx).toBeGreaterThanOrEqual(0);
    expect(recentIdx).toBeGreaterThan(newWindowIdx);
    expect(newBrainIdx - recentIdx).toBe(1);
    expect(openFolderIdx - newBrainIdx).toBe(1);
    expect(duplicateIdx).toBeGreaterThan(openFolderIdx);
  });

  test('does NOT reintroduce the ambiguous "New Project…" label (regression guard)', () => {
    const template = buildMenuTemplate(makeDeps({ onNewProject: vi.fn(() => {}) }));
    expect(findByLabel(template, 'New Brain…')).toBeUndefined();
    expect(findByLabel(template, 'New brain…')).toBeDefined();
  });
});

describe('buildMenuTemplate — View menu visibility toggles + tree-scoped expand/collapse', () => {
  test('the native hidden-files item is disabled and unchecked before the window reports or after its brain closes', () => {
    const windows = new EditorViewMenuStateRegistry();
    const item = () =>
      findByLabel(
        buildMenuTemplate(
          makeDeps({
            viewMenuWindow: 'main',
            ...buildViewMenuStateDeps(windows.get(1), () => {}),
          }),
        ),
        'Show hidden files',
      );
    expect(item()).toMatchObject({ checked: false, enabled: false });
    windows.update(1, { showHiddenFiles: true, canChangeShowHiddenFiles: true });
    expect(item()).toMatchObject({ checked: true, enabled: true });
    windows.update(1, { showHiddenFiles: false, canChangeShowHiddenFiles: false });
    expect(item()).toMatchObject({ checked: false, enabled: false });
  });

  test('replacing a checked editor document clears the native check before the new page reports', () => {
    const reports = new EditorViewMenuStateRegistry();
    const window = Object.assign(new EventEmitter(), { id: 1, webContents: new EventEmitter() });
    reports.trackWindow(window, () => {});
    const brainView = { kind: 'brain', brain: localBrainRef(1), name: 'Plans' } as const;
    const item = () => {
      const report = reports.current(window.id);
      const viewMenuWindow = viewMenuWindowFor('main', brainView, report.editorMenuEnabled);
      return findByLabel(
        buildMenuTemplate(
          makeDeps({ viewMenuWindow, ...buildViewMenuStateDeps(report, () => {}) }),
        ),
        'Show hidden files',
      );
    };
    reports.update(window.id, {
      editorMenuEnabled: true,
      showHiddenFiles: true,
      canChangeShowHiddenFiles: true,
    });
    expect(item()).toMatchObject({ checked: true, enabled: true });
    window.webContents.emit('did-navigate');
    expect(item()).toMatchObject({ checked: false, enabled: false });
  });

  test('Show hidden files renders as a checkbox-type item', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleShowHiddenFiles: vi.fn(() => {}),
        showHiddenFilesChecked: false,
        canChangeShowHiddenFiles: true,
      }),
    );
    const item = findByLabel(template, 'Show hidden files');
    expect(item).toBeDefined();
    expect(item?.type).toBe('checkbox');
    expect(item?.checked).toBe(false);
    expect(item?.enabled).toBe(true);
  });

  test('Show hidden files binds Cmd+Shift+. accelerator (Finder convention)', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleShowHiddenFiles: vi.fn(() => {}),
        showHiddenFilesChecked: false,
        canChangeShowHiddenFiles: true,
      }),
    );
    expect(findByLabel(template, 'Show hidden files')?.accelerator).toBe('CmdOrCtrl+Shift+.');
  });

  test('Show hidden files DISABLED when toggle handler missing (unit-test default)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Show hidden files')?.enabled).toBe(false);
  });

  test('Expand all / Collapse all render with visible=true by default', () => {
    const template = buildMenuTemplate(
      makeDeps({ onExpandAll: vi.fn(() => {}), onCollapseAll: vi.fn(() => {}) }),
    );
    expect(findByLabel(template, 'Expand all')?.visible).toBe(true);
    expect(findByLabel(template, 'Collapse all')?.visible).toBe(true);
  });

  test('Expand all HIDDEN when canExpandAll === false (smart-hide per D15)', () => {
    const template = buildMenuTemplate(
      makeDeps({ onExpandAll: vi.fn(() => {}), canExpandAll: false }),
    );
    expect(findByLabel(template, 'Expand all')?.visible).toBe(false);
  });

  test('Collapse all HIDDEN when canCollapseAll === false', () => {
    const template = buildMenuTemplate(
      makeDeps({ onCollapseAll: vi.fn(() => {}), canCollapseAll: false }),
    );
    expect(findByLabel(template, 'Collapse all')?.visible).toBe(false);
  });

  test('View menu click handlers dispatch to deps', () => {
    const onToggleShowHiddenFiles = vi.fn(() => {});
    const onExpandAll = vi.fn(() => {});
    const onCollapseAll = vi.fn(() => {});
    const template = buildMenuTemplate(
      makeDeps({
        onToggleShowHiddenFiles,
        onExpandAll,
        onCollapseAll,
      }),
    );
    (findByLabel(template, 'Show hidden files')?.click as (() => void) | undefined)?.();
    expect(onToggleShowHiddenFiles).toHaveBeenCalledTimes(1);
    (findByLabel(template, 'Expand all')?.click as (() => void) | undefined)?.();
    expect(onExpandAll).toHaveBeenCalledTimes(1);
    (findByLabel(template, 'Collapse all')?.click as (() => void) | undefined)?.();
    expect(onCollapseAll).toHaveBeenCalledTimes(1);
  });

  test("View menu retains today's Zoom + Fullscreen items (regression guard)", () => {
    const template = buildMenuTemplate(makeDeps());
    const view = findByLabel(template, 'View');
    expect(view).toBeDefined();
    const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
    const roles = sub?.map((i) => i.role).filter(Boolean) ?? [];
    for (const zoom of ['Actual Size', 'Zoom In', 'Zoom Out'])
      expect(findByLabel(sub ?? [], zoom)).toBeDefined();
    expect(roles).toContain('togglefullscreen');
  });

  test('New View menu items appear BEFORE Zoom items (FR17 / D38 placement)', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleShowHiddenFiles: vi.fn(() => {}),
        onExpandAll: vi.fn(() => {}),
      }),
    );
    const view = findByLabel(template, 'View');
    const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
    expect(sub).toBeDefined();
    const labels = sub?.map((i) => (i.role ? `[role:${i.role}]` : (i.label ?? '[sep]'))) ?? [];
    const showHiddenFilesIdx = labels.indexOf('Show hidden files');
    const expandAllIdx = labels.indexOf('Expand all');
    const resetZoomIdx = labels.indexOf('Actual Size');
    expect(showHiddenFilesIdx).toBeGreaterThan(-1);
    expect(resetZoomIdx).toBeGreaterThan(showHiddenFilesIdx);
    expect(resetZoomIdx).toBeGreaterThan(expandAllIdx);
  });
});

describe('buildMenuTemplate — View → visibility group', () => {
  test('the visibility group holds Show hidden files alone, with no config-folder or only-markdown toggle', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleShowHiddenFiles: vi.fn(() => {}),
        onExpandAll: vi.fn(() => {}),
      }),
    );
    const view = findByLabel(template, 'View');
    const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
    const labels = sub?.map((i) => (i.role ? `[role:${i.role}]` : (i.label ?? '[sep]'))) ?? [];
    const hiddenIdx = labels.indexOf('Show hidden files');
    expect(hiddenIdx).toBeGreaterThan(-1);
    expect(labels[hiddenIdx - 1]).toBe('[sep]');
    expect(labels[hiddenIdx + 1]).toBe('[sep]');
    expect(labels.indexOf('Expand all')).toBeGreaterThan(hiddenIdx + 1);
    expect(labels).not.toContain('Show .openknowledge folders');
    expect(labels).not.toContain('Show only markdown files');
  });
});

describe('buildMenuTemplate — View → Show/Hide sidebar', () => {
  test('renders "Hide sidebar" when sidebarVisible is true (or undefined default)', () => {
    const expanded = buildMenuTemplate(
      makeDeps({ onToggleSidebar: vi.fn(() => {}), sidebarVisible: true }),
    );
    expect(findByLabel(expanded, 'Hide sidebar')).toBeDefined();
    expect(findByLabel(expanded, 'Show sidebar')).toBeUndefined();

    const defaultDeps = buildMenuTemplate(makeDeps({ onToggleSidebar: vi.fn(() => {}) }));
    expect(findByLabel(defaultDeps, 'Hide sidebar')).toBeDefined();
    expect(findByLabel(defaultDeps, 'Show sidebar')).toBeUndefined();
  });

  test('renders "Show sidebar" when sidebarVisible is false', () => {
    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleSidebar: vi.fn(() => {}), sidebarVisible: false }),
    );
    expect(findByLabel(collapsed, 'Show sidebar')).toBeDefined();
    expect(findByLabel(collapsed, 'Hide sidebar')).toBeUndefined();
  });

  test('binds CmdOrCtrl+Alt+S accelerator (⌥⌘S on macOS, Apple HIG sidebar convention)', () => {
    const template = buildMenuTemplate(makeDeps({ onToggleSidebar: vi.fn(() => {}) }));
    expect(findByLabel(template, 'Hide sidebar')?.accelerator).toBe('CmdOrCtrl+Alt+S');

    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleSidebar: vi.fn(() => {}), sidebarVisible: false }),
    );
    expect(findByLabel(collapsed, 'Show sidebar')?.accelerator).toBe('CmdOrCtrl+Alt+S');
  });

  test('DISABLED when toggle handler missing (unit-test default)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Hide sidebar')?.enabled).toBe(false);
  });

  test('click dispatches deps.onToggleSidebar', () => {
    const onToggleSidebar = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onToggleSidebar, sidebarVisible: true }));
    (findByLabel(template, 'Hide sidebar')?.click as (() => void) | undefined)?.();
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    const onToggleSidebar2 = vi.fn(() => {});
    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleSidebar: onToggleSidebar2, sidebarVisible: false }),
    );
    (findByLabel(collapsed, 'Show sidebar')?.click as (() => void) | undefined)?.();
    expect(onToggleSidebar2).toHaveBeenCalledTimes(1);
  });

  test('Show/Hide sidebar precedes Show hidden files in the View submenu', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleSidebar: vi.fn(() => {}),
        onToggleShowHiddenFiles: vi.fn(() => {}),
      }),
    );
    const view = findByLabel(template, 'View');
    const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
    const labels = sub?.map((i) => (i.role ? `[role:${i.role}]` : (i.label ?? '[sep]'))) ?? [];
    const sidebarIdx = labels.indexOf('Hide sidebar');
    const showHiddenFilesIdx = labels.indexOf('Show hidden files');
    expect(sidebarIdx).toBeGreaterThan(-1);
    expect(showHiddenFilesIdx).toBeGreaterThan(sidebarIdx);
  });

  test('renders "Hide document panel" when docPanelVisible is unset or true', () => {
    const unsetDeps = buildMenuTemplate(makeDeps({ onToggleDocPanel: vi.fn(() => {}) }));
    expect(findByLabel(unsetDeps, 'Hide document panel')).toBeDefined();
    expect(findByLabel(unsetDeps, 'Show document panel')).toBeUndefined();

    const visible = buildMenuTemplate(
      makeDeps({ onToggleDocPanel: vi.fn(() => {}), docPanelVisible: true }),
    );
    expect(findByLabel(visible, 'Hide document panel')).toBeDefined();
    expect(findByLabel(visible, 'Show document panel')).toBeUndefined();
  });

  test('renders "Show document panel" when docPanelVisible is false', () => {
    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleDocPanel: vi.fn(() => {}), docPanelVisible: false }),
    );
    expect(findByLabel(collapsed, 'Show document panel')).toBeDefined();
    expect(findByLabel(collapsed, 'Hide document panel')).toBeUndefined();
  });

  test('Document panel binds CmdOrCtrl+Alt+B accelerator (⌥⌘B on macOS, VS Code Secondary Side Bar convention)', () => {
    const visible = buildMenuTemplate(makeDeps({ onToggleDocPanel: vi.fn(() => {}) }));
    expect(findByLabel(visible, 'Hide document panel')?.accelerator).toBe('CmdOrCtrl+Alt+B');

    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleDocPanel: vi.fn(() => {}), docPanelVisible: false }),
    );
    expect(findByLabel(collapsed, 'Show document panel')?.accelerator).toBe('CmdOrCtrl+Alt+B');
  });

  test('Document panel DISABLED when toggle handler missing (unit-test default)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Hide document panel')?.enabled).toBe(false);
  });

  test('Document panel click dispatches deps.onToggleDocPanel', () => {
    const onToggleDocPanel = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onToggleDocPanel, docPanelVisible: true }));
    (findByLabel(template, 'Hide document panel')?.click as (() => void) | undefined)?.();
    expect(onToggleDocPanel).toHaveBeenCalledTimes(1);

    const onToggleDocPanel2 = vi.fn(() => {});
    const collapsed = buildMenuTemplate(
      makeDeps({ onToggleDocPanel: onToggleDocPanel2, docPanelVisible: false }),
    );
    (findByLabel(collapsed, 'Show document panel')?.click as (() => void) | undefined)?.();
    expect(onToggleDocPanel2).toHaveBeenCalledTimes(1);
  });

  test('note windows omit editor-only panel, sidebar, and terminal commands', () => {
    const template = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({
        noteWindow: true,
        onToggleSidebar: vi.fn(() => {}),
        onToggleDocPanel: vi.fn(() => {}),
        onToggleTerminal: vi.fn(() => {}),
        onMoveTerminal: vi.fn(() => {}),
        onNewTerminal: vi.fn(() => {}),
        onNewTerminalWindow: vi.fn(() => {}),
        onKillTerminal: vi.fn(() => {}),
        terminalLive: true,
        onToggleAgentPanel: vi.fn(() => {}),
      }),
    );

    expect(findByLabel(template, 'Hide sidebar')).toBeUndefined();
    expect(findByLabel(template, 'Show sidebar')).toBeUndefined();
    expect(findByLabel(template, 'Hide document panel')).toBeUndefined();
    expect(findByLabel(template, 'Show document panel')).toBeUndefined();
    expect(findByLabel(template, 'Show Terminal')).toBeUndefined();
    expect(findByLabel(template, 'Hide Terminal')).toBeUndefined();
    expect(findByLabel(template, 'Move Terminal to right')).toBeUndefined();
    expect(findByLabel(template, 'Move Terminal to bottom')).toBeUndefined();
    expect(findByLabel(template, 'New Terminal')).toBeUndefined();
    expect(findByLabel(template, 'Kill Terminal')).toBeUndefined();
    expect(findByLabel(template, 'New Terminal Window')).toBeDefined();
    expect(findByLabel(template, 'Show Agents')).toBeUndefined();
    expect(findByLabel(template, 'Hide Agents')).toBeUndefined();
  });
});

describe('buildMenuTemplate — View → Show/Hide Terminal', () => {
  test('renders "Show Terminal" when terminalVisible is unset or false', () => {
    const unsetDeps = buildMenuTemplate(makeDeps({ onToggleTerminal: vi.fn(() => {}) }));
    expect(findByLabel(unsetDeps, 'Show Terminal')).toBeDefined();
    expect(findByLabel(unsetDeps, 'Hide Terminal')).toBeUndefined();

    const hidden = buildMenuTemplate(
      makeDeps({ onToggleTerminal: vi.fn(() => {}), terminalVisible: false }),
    );
    expect(findByLabel(hidden, 'Show Terminal')).toBeDefined();
    expect(findByLabel(hidden, 'Hide Terminal')).toBeUndefined();
  });

  test('renders "Hide Terminal" when terminalVisible is true', () => {
    const visible = buildMenuTemplate(
      makeDeps({ onToggleTerminal: vi.fn(() => {}), terminalVisible: true }),
    );
    expect(findByLabel(visible, 'Hide Terminal')).toBeDefined();
    expect(findByLabel(visible, 'Show Terminal')).toBeUndefined();
  });

  test('Terminal binds CmdOrCtrl+J accelerator (⌘J on macOS, VS Code panel convention)', () => {
    const hidden = buildMenuTemplate(makeDeps({ onToggleTerminal: vi.fn(() => {}) }));
    expect(findByLabel(hidden, 'Show Terminal')?.accelerator).toBe('CmdOrCtrl+J');

    const visible = buildMenuTemplate(
      makeDeps({ onToggleTerminal: vi.fn(() => {}), terminalVisible: true }),
    );
    expect(findByLabel(visible, 'Hide Terminal')?.accelerator).toBe('CmdOrCtrl+J');
  });

  test('Terminal DISABLED when toggle handler missing (unit-test default)', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Show Terminal')?.enabled).toBe(false);
  });

  test('Terminal click dispatches deps.onToggleTerminal', () => {
    const onToggleTerminal = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onToggleTerminal }));
    (findByLabel(template, 'Show Terminal')?.click as (() => void) | undefined)?.();
    expect(onToggleTerminal).toHaveBeenCalledTimes(1);

    const onToggleTerminal2 = vi.fn(() => {});
    const visible = buildMenuTemplate(
      makeDeps({ onToggleTerminal: onToggleTerminal2, terminalVisible: true }),
    );
    (findByLabel(visible, 'Hide Terminal')?.click as (() => void) | undefined)?.();
    expect(onToggleTerminal2).toHaveBeenCalledTimes(1);
  });

  test('Terminal follows the Document Panel toggle and precedes the Zoom cluster', () => {
    const template = buildMenuTemplate(
      makeDeps({ onToggleDocPanel: vi.fn(() => {}), onToggleTerminal: vi.fn(() => {}) }),
    );
    const view = findByLabel(template, 'View');
    const sub = view?.submenu as MenuItemConstructorOptions[] | undefined;
    const labels = sub?.map((i) => (i.role ? `[role:${i.role}]` : (i.label ?? '[sep]'))) ?? [];
    const docPanelIdx = labels.indexOf('Hide document panel');
    const terminalIdx = labels.indexOf('Show Terminal');
    const resetZoomIdx = labels.indexOf('Actual Size');
    expect(terminalIdx).toBeGreaterThan(docPanelIdx);
    expect(resetZoomIdx).toBeGreaterThan(terminalIdx);
  });
});

describe('buildMenuTemplate — View → Show/Hide Agents', () => {
  test('renders "Show Agents" when agentPanelVisible is unset or false', () => {
    const unset = buildMenuTemplate(makeDeps({ onToggleAgentPanel: vi.fn(() => {}) }));
    expect(findByLabel(unset, 'Show Agents')).toBeDefined();
    expect(findByLabel(unset, 'Hide Agents')).toBeUndefined();

    const hidden = buildMenuTemplate(
      makeDeps({ onToggleAgentPanel: vi.fn(() => {}), agentPanelVisible: false }),
    );
    expect(findByLabel(hidden, 'Show Agents')).toBeDefined();
  });

  test('renders "Hide Agents" when agentPanelVisible is true', () => {
    const visible = buildMenuTemplate(
      makeDeps({ onToggleAgentPanel: vi.fn(() => {}), agentPanelVisible: true }),
    );
    expect(findByLabel(visible, 'Hide Agents')).toBeDefined();
    expect(findByLabel(visible, 'Show Agents')).toBeUndefined();
  });

  test('Agents binds CmdOrCtrl+L (the terminal keeps ⌘J)', () => {
    const template = buildMenuTemplate(
      makeDeps({ onToggleAgentPanel: vi.fn(() => {}), onToggleTerminal: vi.fn(() => {}) }),
    );
    expect(findByLabel(template, 'Show Agents')?.accelerator).toBe('CmdOrCtrl+L');
    expect(findByLabel(template, 'Show Terminal')?.accelerator).toBe('CmdOrCtrl+J');
  });

  test('Agents click dispatches deps.onToggleAgentPanel', () => {
    const onToggleAgentPanel = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onToggleAgentPanel }));
    (findByLabel(template, 'Show Agents')?.click as (() => void) | undefined)?.();
    expect(onToggleAgentPanel).toHaveBeenCalledTimes(1);
  });

  test('Agents DISABLED when the toggle handler is missing', () => {
    expect(findByLabel(buildMenuTemplate(makeDeps()), 'Show Agents')?.enabled).toBe(false);
  });

  test('Agents stays wired when every terminal handler is stripped', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onToggleAgentPanel: vi.fn(() => {}),
        onToggleTerminal: undefined,
        onMoveTerminal: undefined,
        onNewTerminal: undefined,
        onKillTerminal: undefined,
      }),
    );
    expect(findByLabel(template, 'Show Agents')?.enabled).toBe(true);
    expect(findByLabel(template, 'Show Terminal')?.enabled).toBe(false);
    expect(findByLabel(template, 'Move Terminal to right')?.enabled).toBe(false);
  });

  test('Agents follows the Terminal toggle in the View panel cluster', () => {
    const template = buildMenuTemplate(
      makeDeps({ onToggleTerminal: vi.fn(() => {}), onToggleAgentPanel: vi.fn(() => {}) }),
    );
    const sub = findByLabel(template, 'View')?.submenu as MenuItemConstructorOptions[] | undefined;
    const labels = sub?.map((i) => (i.role ? `[role:${i.role}]` : (i.label ?? '[sep]'))) ?? [];
    expect(labels.indexOf('Show Agents')).toBeGreaterThan(labels.indexOf('Show Terminal'));
  });
});

describe('buildMenuTemplate — top-level Terminal menu', () => {
  test('inserts a Terminal menu between View and Window', () => {
    const labels = buildMenuTemplate(makeDeps()).map((t) => t.label);
    const viewIdx = labels.indexOf('View');
    const terminalIdx = labels.indexOf('Terminal');
    const windowIdx = labels.indexOf('Window');
    expect(terminalIdx).toBeGreaterThan(viewIdx);
    expect(windowIdx).toBeGreaterThan(terminalIdx);
  });

  test('contains new, window, placement, and kill actions in order', () => {
    const template = buildMenuTemplate(
      makeDeps({
        onNewTerminal: vi.fn(() => {}),
        onNewTerminalWindow: vi.fn(() => {}),
        onMoveTerminal: vi.fn(() => {}),
        onKillTerminal: vi.fn(() => {}),
      }),
    );
    const sub = findByLabel(template, 'Terminal')?.submenu as
      | MenuItemConstructorOptions[]
      | undefined;
    expect(sub?.map((i) => i.label)).toEqual([
      'New Terminal',
      'New Terminal Window',
      'Move Terminal to right',
      'Kill Terminal',
    ]);
    expect(findByLabel(template, 'New Terminal')?.accelerator).toBeUndefined();
  });

  test('placement label inverts with current home and dispatches the shared action', () => {
    const onMoveTerminal = vi.fn(() => {});
    const bottom = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({ terminalPlacement: 'bottom', onMoveTerminal }),
    );
    const moveRight = findByLabel(bottom, 'Move Terminal to right');
    expect(moveRight?.enabled).toBe(true);
    (moveRight?.click as (() => void) | undefined)?.();
    expect(onMoveTerminal).toHaveBeenCalledTimes(1);

    const right = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({ terminalPlacement: 'right', onMoveTerminal }),
    );
    expect(findByLabel(right, 'Move Terminal to bottom')).toBeDefined();
    expect(findByLabel(right, 'Move Terminal to right')).toBeUndefined();
  });

  test('New Terminal dispatches onNewTerminal; disabled when the handler is unwired', () => {
    const onNewTerminal = vi.fn(() => {});
    const item = findByLabel(
      buildMenuTemplateForPlatform('darwin', makeDeps({ onNewTerminal })),
      'New Terminal',
    );
    expect(item?.enabled).toBe(true);
    (item?.click as (() => void) | undefined)?.();
    expect(onNewTerminal).toHaveBeenCalledTimes(1);

    expect(
      findByLabel(buildMenuTemplateForPlatform('darwin', makeDeps()), 'New Terminal')?.enabled,
    ).toBe(false);
  });

  test('Kill Terminal is disabled with no live session, enabled + kills when one is live', () => {
    const offline = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({ onKillTerminal: vi.fn(() => {}) }),
    );
    expect(findByLabel(offline, 'Kill Terminal')?.enabled).toBe(false);

    const unwired = buildMenuTemplateForPlatform('darwin', makeDeps({ terminalLive: true }));
    expect(findByLabel(unwired, 'Kill Terminal')?.enabled).toBe(false);

    const onKillTerminal = vi.fn(() => {});
    const live = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({ onKillTerminal, terminalLive: true }),
    );
    const killItem = findByLabel(live, 'Kill Terminal');
    expect(killItem?.enabled).toBe(true);
    (killItem?.click as (() => void) | undefined)?.();
    expect(onKillTerminal).toHaveBeenCalledTimes(1);
  });

  test('PTY-backed commands are enabled on Linux when handlers are wired', () => {
    const linux = buildMenuTemplateForPlatform(
      'linux',
      makeDeps({
        onToggleTerminal: vi.fn(() => {}),
        onMoveTerminal: vi.fn(() => {}),
        onNewTerminal: vi.fn(() => {}),
        onNewTerminalWindow: vi.fn(() => {}),
        onKillTerminal: vi.fn(() => {}),
        terminalLive: true,
      }),
    );

    expect(findByLabel(linux, 'Show Terminal')?.enabled).toBe(true);
    expect(findByLabel(linux, 'Move Terminal to right')?.enabled).toBe(true);
    expect(findByLabel(linux, 'New Terminal')?.enabled).toBe(true);
    expect(findByLabel(linux, 'New Terminal Window')?.enabled).toBe(true);
    expect(findByLabel(linux, 'Kill Terminal')?.enabled).toBe(true);
  });

  test('PTY-backed commands are enabled on supported Windows builds', () => {
    const windows = buildMenuTemplateForPlatform(
      'win32',
      makeDeps({
        onToggleTerminal: vi.fn(() => {}),
        onMoveTerminal: vi.fn(() => {}),
        onNewTerminal: vi.fn(() => {}),
        onNewTerminalWindow: vi.fn(() => {}),
        onKillTerminal: vi.fn(() => {}),
        terminalLive: true,
      }),
    );

    expect(findByLabel(windows, 'Show Terminal')?.enabled).toBe(true);
    expect(findByLabel(windows, 'Move Terminal to right')?.enabled).toBe(true);
    expect(findByLabel(windows, 'New Terminal')?.enabled).toBe(true);
    expect(findByLabel(windows, 'New Terminal Window')?.enabled).toBe(true);
    expect(findByLabel(windows, 'Kill Terminal')?.enabled).toBe(true);
  });

  test('pre-floor Windows disables every PTY-backed menu affordance', () => {
    const windows = buildMenuTemplateForPlatform(
      'win32',
      makeDeps({
        terminalCapable: false,
        onToggleTerminal: vi.fn(() => {}),
        onMoveTerminal: vi.fn(() => {}),
        onNewTerminal: vi.fn(() => {}),
        onNewTerminalWindow: vi.fn(() => {}),
        onKillTerminal: vi.fn(() => {}),
        terminalLive: true,
      }),
    );

    expect(findByLabel(windows, 'Show Terminal')?.enabled).toBe(false);
    expect(findByLabel(windows, 'Move Terminal to right')?.enabled).toBe(false);
    expect(findByLabel(windows, 'New Terminal')?.enabled).toBe(false);
    expect(findByLabel(windows, 'New Terminal Window')?.enabled).toBe(false);
    expect(findByLabel(windows, 'Kill Terminal')?.enabled).toBe(false);
  });

  test('the View → Show/Hide Terminal toggle is preserved alongside the Terminal menu', () => {
    const template = buildMenuTemplate(makeDeps({ onToggleTerminal: vi.fn(() => {}) }));
    expect(findByLabel(template, 'Show Terminal')).toBeDefined();
    expect(findByLabel(template, 'Terminal')).toBeDefined();
  });
});

describe('buildMenuTemplate — Edit → Check spelling while typing', () => {
  function editSubmenu(deps: MenuDeps): MenuItemConstructorOptions[] {
    const edit = findByLabel(buildMenuTemplate(deps), 'Edit');
    const sub = edit?.submenu as MenuItemConstructorOptions[] | undefined;
    if (!sub) throw new Error('Edit submenu missing');
    return sub;
  }

  test('renders as a checkbox-type item, checked when spellCheckEnabled is true', () => {
    const item = findByLabel(
      buildMenuTemplate(makeDeps({ spellCheckEnabled: true, onToggleSpellCheck: vi.fn(() => {}) })),
      'Check spelling while typing',
    );
    expect(item).toBeDefined();
    expect(item?.type).toBe('checkbox');
    expect(item?.checked).toBe(true);
  });

  test('renders unchecked when spellCheckEnabled is false', () => {
    const item = findByLabel(
      buildMenuTemplate(
        makeDeps({ spellCheckEnabled: false, onToggleSpellCheck: vi.fn(() => {}) }),
      ),
      'Check spelling while typing',
    );
    expect(item?.checked).toBe(false);
  });

  test('ENABLED when onToggleSpellCheck handler is provided', () => {
    const item = findByLabel(
      buildMenuTemplate(makeDeps({ onToggleSpellCheck: vi.fn(() => {}) })),
      'Check spelling while typing',
    );
    expect(item?.enabled).toBe(true);
  });

  test('DISABLED when onToggleSpellCheck handler is missing (unit-test default = unwired)', () => {
    const item = findByLabel(buildMenuTemplate(makeDeps()), 'Check spelling while typing');
    expect(item?.enabled).toBe(false);
  });

  test('click dispatches deps.onToggleSpellCheck', () => {
    const onToggleSpellCheck = vi.fn(() => {});
    const item = findByLabel(
      buildMenuTemplate(makeDeps({ onToggleSpellCheck })),
      'Check spelling while typing',
    );
    (item?.click as (() => void) | undefined)?.();
    expect(onToggleSpellCheck).toHaveBeenCalledTimes(1);
  });

  test('click is a safe no-op when onToggleSpellCheck dep is omitted', () => {
    const item = findByLabel(buildMenuTemplate(makeDeps()), 'Check spelling while typing');
    expect(() => (item?.click as (() => void) | undefined)?.()).not.toThrow();
  });

  test('lives in the Edit submenu after the Select All role', () => {
    const sub = editSubmenu(makeDeps({ onToggleSpellCheck: vi.fn(() => {}) }));
    const selectAllIdx = sub.findIndex((i) => i.role === 'selectAll');
    const spellIdx = sub.findIndex((i) => i.label === 'Check spelling while typing');
    expect(selectAllIdx).toBeGreaterThanOrEqual(0);
    expect(spellIdx).toBeGreaterThan(selectAllIdx);
  });
});

describe('Terminal menu — New Terminal Window', () => {
  test('appears in the Terminal submenu beside New Terminal', () => {
    const template = buildMenuTemplateForPlatform(
      'darwin',
      makeDeps({ onNewTerminalWindow: vi.fn(() => {}) }),
    );
    const terminalMenu = template.find((i) => i.label === 'Terminal');
    const sub = terminalMenu?.submenu as MenuItemConstructorOptions[] | undefined;
    if (!sub) throw new Error('Terminal submenu missing');
    const labels = sub.map((i) => i.label);
    expect(labels).toContain('New Terminal');
    expect(labels).toContain('New Terminal Window');
  });

  test('renders with no keyboard accelerator', () => {
    const item = findByLabel(
      buildMenuTemplateForPlatform('darwin', makeDeps({ onNewTerminalWindow: vi.fn(() => {}) })),
      'New Terminal Window',
    );
    expect(item).toBeDefined();
    expect(item?.accelerator).toBeUndefined();
  });

  test('click invokes onNewTerminalWindow', () => {
    const onNewTerminalWindow = vi.fn(() => {});
    const item = findByLabel(
      buildMenuTemplateForPlatform('darwin', makeDeps({ onNewTerminalWindow })),
      'New Terminal Window',
    );
    (item?.click as (() => void) | undefined)?.();
    expect(onNewTerminalWindow).toHaveBeenCalledTimes(1);
  });

  test('disabled when the dep is omitted, enabled when wired', () => {
    expect(
      findByLabel(buildMenuTemplateForPlatform('darwin', makeDeps()), 'New Terminal Window')
        ?.enabled,
    ).toBe(false);
    const wired = findByLabel(
      buildMenuTemplateForPlatform('darwin', makeDeps({ onNewTerminalWindow: vi.fn(() => {}) })),
      'New Terminal Window',
    );
    expect(wired?.enabled).toBe(true);
  });
});

describe('buildMenuTemplate — View navigation history', () => {
  test('does not add a standalone Go menu', () => {
    const labels = buildMenuTemplate(makeDeps()).map((item) => item.label);
    expect(labels).not.toContain('Go');
  });

  test('starts View with Back before Forward and platform-specific accelerators', () => {
    const callbacks = {
      onNavigateBack: vi.fn(() => {}),
      onNavigateForward: vi.fn(() => {}),
    };

    const mac = buildMenuTemplateForPlatform('darwin', makeDeps(callbacks));
    const macRows = findByLabel(mac, 'View')?.submenu as MenuItemConstructorOptions[] | undefined;
    expect(macRows?.slice(0, 2).map((item) => item.label)).toEqual(['Back', 'Forward']);
    expect(findByLabel(mac, 'Back')?.accelerator).toBe('Cmd+[');
    expect(findByLabel(mac, 'Forward')?.accelerator).toBe('Cmd+]');

    const windows = buildMenuTemplateForPlatform('win32', makeDeps(callbacks));
    const windowsRows = findByLabel(windows, 'View')?.submenu as
      | MenuItemConstructorOptions[]
      | undefined;
    expect(windowsRows?.slice(0, 2).map((item) => item.label)).toEqual(['Back', 'Forward']);
    expect(findByLabel(windows, 'Back')?.accelerator).toBe('Alt+Left');
    expect(findByLabel(windows, 'Forward')?.accelerator).toBe('Alt+Right');
  });

  test('invokes each callback exactly once', () => {
    const onNavigateBack = vi.fn(() => {});
    const onNavigateForward = vi.fn(() => {});
    const template = buildMenuTemplate(makeDeps({ onNavigateBack, onNavigateForward }));

    (findByLabel(template, 'Back')?.click as (() => void) | undefined)?.();
    expect(onNavigateBack).toHaveBeenCalledOnce();
    expect(onNavigateForward).not.toHaveBeenCalled();

    (findByLabel(template, 'Forward')?.click as (() => void) | undefined)?.();
    expect(onNavigateBack).toHaveBeenCalledOnce();
    expect(onNavigateForward).toHaveBeenCalledOnce();
  });

  test('disables both rows when their callbacks are unwired', () => {
    const template = buildMenuTemplate(makeDeps());
    expect(findByLabel(template, 'Back')?.enabled).toBe(false);
    expect(findByLabel(template, 'Forward')?.enabled).toBe(false);
  });
});

describe('Window → Open in New Window', () => {
  const LABEL = 'Open in New Window';

  test('is enabled when the focused window has a document active', () => {
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/alpha.md') },
        onOpenInNewWindow: vi.fn(() => {}),
      }),
    );
    expect(findByLabel(template, LABEL)?.enabled).toBe(true);
  });

  test('is disabled when the focused window has no document active', () => {
    for (const activeTarget of [
      { kind: 'folder' as const, identifier: 'notes' },
      { kind: 'asset' as const, identifier: 'images/cat.png' },
      { kind: null as const },
    ]) {
      const template = buildMenuTemplate(
        makeDeps({ activeTarget, onOpenInNewWindow: vi.fn(() => {}) }),
      );
      expect(findByLabel(template, LABEL)?.enabled).toBe(false);
    }
  });

  test('is disabled when the handler is unwired', () => {
    const template = buildMenuTemplate(
      makeDeps({ activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/alpha.md') } }),
    );
    expect(findByLabel(template, LABEL)?.enabled).toBe(false);
  });

  test('invokes its handler once', () => {
    const onOpenInNewWindow = vi.fn(() => {});
    const template = buildMenuTemplate(
      makeDeps({
        activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/alpha.md') },
        onOpenInNewWindow,
      }),
    );

    (findByLabel(template, LABEL)?.click as (() => void) | undefined)?.();
    expect(onOpenInNewWindow).toHaveBeenCalledOnce();
  });

  test('sits in the Window menu on both platform branches', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const template = buildMenuTemplateForPlatform(
        platform,
        makeDeps({
          activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/alpha.md') },
          onOpenInNewWindow: vi.fn(() => {}),
        }),
      );
      const windowMenu = template.find((item) => item.label === 'Window');
      const sub = windowMenu?.submenu as MenuItemConstructorOptions[] | undefined;
      expect(findByLabel(sub ?? [], LABEL)).toBeDefined();
    }
  });
});

describe('project capability gating', () => {
  const CLOUD_DISABLED_LABELS = [REVEAL_LABEL, 'Open with AI', 'Full path'] as const;

  function localOnlyDeps(overrides: Partial<MenuDeps> = {}): MenuDeps {
    return makeDeps({
      activeTarget: { kind: 'doc', path: 'notes/plan.md' },
      onRevealInFinder: vi.fn(() => {}),
      onSendToAi: vi.fn(() => {}),
      onCopyFullPath: vi.fn(() => {}),
      onRename: vi.fn(() => {}),
      onNewFile: vi.fn(() => {}),
      reconfigureMcpWiring: vi.fn(() => {}),
      getRecentFiles: () => [{ path: '/tmp/a.md', name: 'a.md' }],
      clearRecentFiles: vi.fn(() => {}),
      ...overrides,
    });
  }

  test('local windows keep every local-only command enabled', () => {
    const template = buildMenuTemplate(localOnlyDeps());
    for (const label of CLOUD_DISABLED_LABELS) {
      expect(findByLabel(template, label)?.enabled, label).toBe(true);
    }
  });

  test('localFs:false disables the local-only commands', () => {
    const template = buildMenuTemplate(localOnlyDeps({ localFs: false }));
    for (const label of CLOUD_DISABLED_LABELS) {
      expect(findByLabel(template, label)?.enabled, label).toBe(false);
    }
  });

  test('localFs:false drops the Recent Files submenu', () => {
    expect(findByLabel(buildMenuTemplate(localOnlyDeps()), 'Recent files')).toBeDefined();
    expect(
      findByLabel(buildMenuTemplate(localOnlyDeps({ localFs: false })), 'Recent files'),
    ).toBeUndefined();
  });

  test('a cloud window with folder sync on and running enables Reveal and only Reveal', () => {
    const template = buildMenuTemplate(localOnlyDeps({ localFs: false, syncedFolder: true }));
    const enabled = Object.fromEntries(
      CLOUD_DISABLED_LABELS.map((label) => [label, findByLabel(template, label)?.enabled]),
    );
    expect(enabled).toEqual({
      [REVEAL_LABEL]: true,
      'Open with AI': false,
      'Full path': false,
    });
    expect(findByLabel(template, 'Recent files')).toBeUndefined();
  });

  test('a cloud note window with folder sync on and running keeps Reveal enabled and choosing it asks to reveal', () => {
    const onRevealInFinder = vi.fn(() => {});
    const template = buildMenuTemplate(
      localOnlyDeps({
        localFs: false,
        syncedFolder: true,
        noteWindow: true,
        onRevealInFinder,
      }),
    );
    const reveal = findByLabel(template, REVEAL_LABEL);
    expect(reveal?.enabled).toBe(true);

    (reveal?.click as (() => void) | undefined)?.();

    expect(onRevealInFinder).toHaveBeenCalledTimes(1);
  });

  test('a cloud window whose folder sync is off or not running keeps Reveal disabled', () => {
    const template = buildMenuTemplate(localOnlyDeps({ localFs: false, syncedFolder: false }));
    expect(findByLabel(template, REVEAL_LABEL)?.enabled).toBe(false);
  });

  test('a cloud window keeps the substrate-independent commands', () => {
    const template = buildMenuTemplate(localOnlyDeps({ localFs: false }));
    expect(findByLabel(template, 'New file')?.enabled).toBe(true);
    expect(findByLabel(template, 'Set up OpenKnowledge integrations…')?.enabled).toBe(true);
    expect(findByLabel(template, 'Recent brain')).toBeDefined();
  });
});

describe('buildMenuTemplate — View → panels', () => {
  test.each<[string, Partial<MenuDeps>]>([
    ['a brain window', {}],
    ['a single-file window', { singleFileWindow: true }],
  ])(
    '%s lists the document panel, Terminal and Agents, with nothing to hide the editor',
    (_window, deps) => {
      const template = buildMenuTemplate(
        makeDeps({
          ...deps,
          ...buildViewMenuStateDeps(createDefaultEditorViewMenuState(), vi.fn()),
        }),
      );
      const view = findByLabel(template, 'View')?.submenu as MenuItemConstructorOptions[];
      const panels = view.flatMap(({ label }) =>
        label !== undefined && /document panel|Editor|Terminal|Agents/.test(label) ? [label] : [],
      );
      expect(panels).toEqual(['Hide document panel', 'Show Terminal', 'Show Agents']);
    },
  );
});

describe('buildMenuTemplate — Edit menu history', () => {
  test.each([
    ['darwin', 'Shift+CmdOrCtrl+Z'],
    ['win32', 'Control+Y'],
    ['linux', 'Shift+CmdOrCtrl+Z'],
  ] as const)('on %s Undo and Redo send the edit history to the renderer', (platform, redo) => {
    const onUndo = vi.fn(() => {});
    const onRedo = vi.fn(() => {});
    const edit = findByLabel(
      buildMenuTemplateForPlatform(platform, makeDeps({ onUndo, onRedo })),
      'Edit',
    );
    const items = Array.isArray(edit?.submenu) ? edit.submenu : [];
    const undo = findByLabel(items, 'Undo');
    const redoItem = findByLabel(items, 'Redo');
    expect({ role: undo?.role, accelerator: undo?.accelerator }).toEqual({
      role: undefined,
      accelerator: 'CmdOrCtrl+Z',
    });
    expect({ role: redoItem?.role, accelerator: redoItem?.accelerator }).toEqual({
      role: undefined,
      accelerator: redo,
    });

    (undo?.click as (() => void) | undefined)?.();
    (redoItem?.click as (() => void) | undefined)?.();

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(1);
  });
});

describe('buildMenuTemplate — View menu zoom', () => {
  test.each(['darwin', 'win32', 'linux'] as const)(
    'on %s the zoom items send each zoom to main on the role accelerators',
    (platform) => {
      const onZoom = vi.fn(() => {});
      const view = findByLabel(
        buildMenuTemplateForPlatform(platform, makeDeps({ onZoom })),
        'View',
      );
      const items = Array.isArray(view?.submenu) ? view.submenu : [];
      const zoomItems = ['Actual Size', 'Zoom In', 'Zoom Out'].map((label) =>
        findByLabel(items, label),
      );

      expect(
        zoomItems.map((item) => ({ role: item?.role, accelerator: item?.accelerator })),
      ).toEqual([
        { role: undefined, accelerator: 'CmdOrCtrl+0' },
        { role: undefined, accelerator: 'CmdOrCtrl+Plus' },
        { role: undefined, accelerator: 'CmdOrCtrl+-' },
      ]);
      for (const item of zoomItems) (item?.click as (() => void) | undefined)?.();
      expect(onZoom.mock.calls).toEqual([['resetZoom'], ['zoomIn'], ['zoomOut']]);
    },
  );
});

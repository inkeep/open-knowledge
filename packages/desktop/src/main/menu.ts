import {
  ALL_FILE_OPS_CAPABILITIES,
  COMMAND_IDENTITIES,
  type CommandContext,
  type CommandEnablementContext,
  type CommandIdentity,
  type CommandMenuPlacement,
  type ContextualTargetKind,
  evaluateCommandAvailability,
  evaluateCommandEnabled,
  type FileOpsCapabilities,
  MENU_LABELS,
  type MenuSection,
  menuLabelForPlatform,
  NATIVE_MENU_LABELS,
  OPEN_KNOWLEDGE_DISCORD_URL,
  OPEN_KNOWLEDGE_DOCS_URL,
  OPEN_KNOWLEDGE_GITHUB_URL,
  type TerminalPlacement,
} from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { BrowserWindow, Dialog, MenuItemConstructorOptions, Task } from 'electron';
import type { EditorActiveTargetSnapshot } from '../shared/ipc-channels.ts';
import { promptForExistingMarkdownFile } from './dialog-helpers.ts';
import { type MenuTranslator, translateEnglish } from './menu-translator.ts';
import { NEW_WINDOW_ARGUMENT } from './url-scheme.ts';
import type { WindowReload } from './window-reload.ts';
import { WINDOW_ZOOM_ACCELERATORS, type WindowZoom } from './window-zoom.ts';

export interface RecentBrainRow {
  readonly brain: BrainIdentity;
  readonly name: string;
}

export type ViewMenuWindow = OkDesktopWindowKind | 'home';

export interface MenuDeps {
  onReload?(reload: WindowReload): void;
  onNavigateBack?(): void;
  onNavigateForward?(): void;
  appName: string;
  showDevToolsMenu: boolean;
  terminalCapable: boolean;
  localFs?: boolean;
  syncedFolder?: boolean;
  viewMenuWindow?: ViewMenuWindow | null;
  dialog: Dialog;
  errorDialogParent(): BrowserWindow | null;
  onNewWindow?(): void;
  onOpenFolder?(): void;
  getRecentBrains?(): ReadonlyArray<RecentBrainRow>;
  openRecentBrain?(brain: BrainIdentity): void;
  clearRecentBrains?(): void;
  openEphemeralFile?(filePath: string): Promise<void>;
  getRecentFiles?(): ReadonlyArray<{ path: string; name: string }>;
  clearRecentFiles?(): void;
  openExternalUrl(url: string): void;
  reconfigureMcpWiring?(): Promise<void> | void;
  openSettings?(): void;
  onReportBug?(): void;
  onSendFeedback?(): void;
  onCheckForUpdates?(): void;
  onUninstall?(): void;
  activeTarget?: EditorActiveTargetSnapshot;
  onOpenInNewWindow?(): void;
  storeOwnsDocIdentity?: boolean;
  fileOps?: FileOpsCapabilities;
  canEdit?: boolean;
  onNewFile?(): void;
  onNewFolder?(): void;
  onNewProject?(): void;
  onRename?(): void;
  onDuplicate?(): void;
  onMoveToTrash?(): void;
  onUndo?(): void;
  onRedo?(): void;
  onZoom(zoom: WindowZoom): void;
  onCloseActiveTabOrWindow?(): void;
  onRevealInFinder?(): void;
  onSendToAi?(): void;
  onCopyFullPath?(): void;
  onCopyRelativePath?(): void;
  showHiddenFilesChecked?: boolean;
  canChangeShowHiddenFiles?: boolean;
  onToggleShowHiddenFiles?(): void;
  sidebarVisible?: boolean;
  onToggleSidebar?(): void;
  noteWindow?: boolean;
  docPanelVisible?: boolean;
  onToggleDocPanel?(): void;
  terminalVisible?: boolean;
  onToggleTerminal?(): void;
  terminalPlacement?: TerminalPlacement;
  onMoveTerminal?(): void;
  agentPanelVisible?: boolean;
  hasEditorSelection?: boolean;
  onToggleAgentPanel?(): void;
  singleFileWindow?: boolean;
  onNewTerminal?(): void;
  onKillTerminal?(): void;
  onNewTerminalWindow?(): void;
  terminalLive?: boolean;
  canExpandAll?: boolean;
  canCollapseAll?: boolean;
  onExpandAll?(): void;
  onCollapseAll?(): void;
  spellCheckEnabled: boolean;
  onToggleSpellCheck?(): void;
  simulateOfflineChecked?: boolean;
  onToggleSimulateOffline?(): void;
  translate?: MenuTranslator;
}

function roleLabelSource(role: string, isMac: boolean): string | undefined {
  switch (role) {
    case 'about':
      return process.platform === 'linux'
        ? NATIVE_MENU_LABELS.roleAboutGeneric
        : NATIVE_MENU_LABELS.roleAbout;
    case 'quit':
      if (isMac) return NATIVE_MENU_LABELS.roleQuit;
      return process.platform === 'win32'
        ? NATIVE_MENU_LABELS.roleExit
        : NATIVE_MENU_LABELS.roleQuitGeneric;
    case 'close':
      return isMac ? NATIVE_MENU_LABELS.roleCloseWindow : NATIVE_MENU_LABELS.roleClose;
    case 'services':
      return NATIVE_MENU_LABELS.roleServices;
    case 'hide':
      return NATIVE_MENU_LABELS.roleHide;
    case 'hideOthers':
      return NATIVE_MENU_LABELS.roleHideOthers;
    case 'unhide':
      return NATIVE_MENU_LABELS.roleUnhide;
    case 'undo':
      return NATIVE_MENU_LABELS.roleUndo;
    case 'redo':
      return NATIVE_MENU_LABELS.roleRedo;
    case 'cut':
      return NATIVE_MENU_LABELS.roleCut;
    case 'copy':
      return NATIVE_MENU_LABELS.roleCopy;
    case 'paste':
      return NATIVE_MENU_LABELS.rolePaste;
    case 'selectAll':
      return NATIVE_MENU_LABELS.roleSelectAll;
    case 'toggleDevTools':
      return NATIVE_MENU_LABELS.roleToggleDevTools;
    case 'resetZoom':
      return NATIVE_MENU_LABELS.roleResetZoom;
    case 'zoomIn':
      return NATIVE_MENU_LABELS.roleZoomIn;
    case 'zoomOut':
      return NATIVE_MENU_LABELS.roleZoomOut;
    case 'togglefullscreen':
      return NATIVE_MENU_LABELS.roleToggleFullScreen;
    case 'minimize':
      return NATIVE_MENU_LABELS.roleMinimize;
    case 'zoom':
      return NATIVE_MENU_LABELS.roleZoom;
    case 'front':
      return NATIVE_MENU_LABELS.roleFront;
    default:
      return undefined;
  }
}

export async function installApplicationMenu(
  deps: MenuDeps & { viewMenuWindow: ViewMenuWindow | null },
): Promise<void> {
  const { Menu } = await import('electron');
  const template = buildMenuTemplate(deps);
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

interface MenuCommandBinding {
  click?(deps: MenuDeps): MenuItemConstructorOptions['click'];
  enabled?(deps: MenuDeps): boolean;
  present?(deps: MenuDeps): boolean;
  checked?(deps: MenuDeps): boolean;
  offeredInSingleFileWindows?: true;
  viewMenuWindows?: readonly ViewMenuWindow[];
}

const EDITOR_PANE_WINDOWS = ['main', 'lone-file'] as const;
const TERMINAL_SESSION_WINDOWS = [...EDITOR_PANE_WINDOWS, 'terminal', 'home'] as const;
const DOCK_WINDOWS = [...EDITOR_PANE_WINDOWS, 'home'] as const;
const NAVIGATION_WINDOWS = [...EDITOR_PANE_WINDOWS, 'note', 'home'] as const;

const MENU_BINDINGS: Record<string, MenuCommandBinding> = {
  'navigate-back': {
    click: (d) => () => d.onNavigateBack?.(),
    enabled: (d) => d.onNavigateBack !== undefined,
    viewMenuWindows: NAVIGATION_WINDOWS,
  },
  'navigate-forward': {
    click: (d) => () => d.onNavigateForward?.(),
    enabled: (d) => d.onNavigateForward !== undefined,
    viewMenuWindows: NAVIGATION_WINDOWS,
  },
  'open-in-new-window': {
    click: (d) => () => d.onOpenInNewWindow?.(),
    enabled: (d) => d.onOpenInNewWindow !== undefined,
  },
  'new-file': { click: (d) => () => d.onNewFile?.(), enabled: (d) => d.onNewFile !== undefined },
  'new-folder': {
    click: (d) => () => d.onNewFolder?.(),
    enabled: (d) => d.onNewFolder !== undefined,
  },
  'new-project': {
    click: (d) => () => d.onNewProject?.(),
    enabled: (d) => d.onNewProject !== undefined,
  },
  'new-window': {
    click: (d) => () => d.onNewWindow?.(),
    enabled: (d) => d.onNewWindow !== undefined,
  },
  'open-folder': {
    click: (d) => () => d.onOpenFolder?.(),
    enabled: (d) => d.onOpenFolder !== undefined,
  },
  'open-file': {
    click: (d) => async () => {
      const picked = await promptForExistingMarkdownFile(d.dialog, {
        errorParent: d.errorDialogParent,
      });
      if (picked) {
        await d.openEphemeralFile?.(picked);
      }
    },
    enabled: (d) => d.openEphemeralFile !== undefined,
  },
  duplicate: { click: (d) => () => d.onDuplicate?.(), enabled: (d) => d.onDuplicate !== undefined },
  rename: { click: (d) => () => d.onRename?.(), enabled: (d) => d.onRename !== undefined },
  'move-to-trash': {
    click: (d) => () => d.onMoveToTrash?.(),
    enabled: (d) => d.onMoveToTrash !== undefined,
  },
  'reveal-in-finder': {
    click: (d) => () => d.onRevealInFinder?.(),
    enabled: (d) => d.onRevealInFinder !== undefined,
  },
  'send-to-ai': {
    click: (d) => () => d.onSendToAi?.(),
    enabled: (d) => d.onSendToAi !== undefined,
  },
  'copy-full-path': {
    click: (d) => () => d.onCopyFullPath?.(),
    enabled: (d) => d.onCopyFullPath !== undefined,
  },
  'copy-relative-path': {
    click: (d) => () => d.onCopyRelativePath?.(),
    enabled: (d) => d.onCopyRelativePath !== undefined,
  },
  'set-up-integrations': {
    click: (d) => () => {
      void d.reconfigureMcpWiring?.();
    },
    present: (d) => d.reconfigureMcpWiring !== undefined,
  },
  settings: { click: (d) => () => d.openSettings?.(), offeredInSingleFileWindows: true },
  'close-tab': {
    click: (d) => () => d.onCloseActiveTabOrWindow?.(),
    enabled: (d) => d.onCloseActiveTabOrWindow !== undefined,
  },
  'check-for-updates': {
    click: (d) => d.onCheckForUpdates,
    present: (d) => d.onCheckForUpdates !== undefined,
  },
  uninstall: { click: (d) => () => d.onUninstall?.(), present: (d) => d.onUninstall !== undefined },
  'new-terminal': {
    click: (d) => () => d.onNewTerminal?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onNewTerminal !== undefined,
    viewMenuWindows: TERMINAL_SESSION_WINDOWS,
  },
  'new-terminal-window': {
    click: (d) => () => d.onNewTerminalWindow?.(),
    enabled: (d) => d.onNewTerminalWindow !== undefined,
  },
  'kill-terminal': {
    click: (d) => () => d.onKillTerminal?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onKillTerminal !== undefined,
    viewMenuWindows: TERMINAL_SESSION_WINDOWS,
  },
  'toggle-spell-check': {
    click: (d) => () => d.onToggleSpellCheck?.(),
    enabled: (d) => d.onToggleSpellCheck !== undefined,
    checked: (d) => d.spellCheckEnabled,
  },
  'toggle-sidebar': {
    click: (d) => () => d.onToggleSidebar?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onToggleSidebar !== undefined,
    viewMenuWindows: ['main', 'home'],
  },
  'toggle-doc-panel': {
    click: (d) => () => d.onToggleDocPanel?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onToggleDocPanel !== undefined,
    viewMenuWindows: EDITOR_PANE_WINDOWS,
  },
  'toggle-terminal': {
    click: (d) => () => d.onToggleTerminal?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onToggleTerminal !== undefined,
    viewMenuWindows: DOCK_WINDOWS,
  },
  'move-terminal': {
    click: (d) => () => d.onMoveTerminal?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onMoveTerminal !== undefined,
    viewMenuWindows: EDITOR_PANE_WINDOWS,
  },
  'toggle-agent-panel': {
    click: (d) => () => d.onToggleAgentPanel?.(),
    present: (d) => d.noteWindow !== true,
    enabled: (d) => d.onToggleAgentPanel !== undefined && d.viewMenuWindow !== 'lone-file',
    viewMenuWindows: DOCK_WINDOWS,
  },
  'toggle-show-hidden-files': {
    click: (d) => () => d.onToggleShowHiddenFiles?.(),
    enabled: (d) => d.onToggleShowHiddenFiles !== undefined,
    checked: (d) =>
      (d.viewMenuWindow === undefined || d.viewMenuWindow === 'main') &&
      d.showHiddenFilesChecked === true,
    viewMenuWindows: ['main'],
  },
  'expand-all-tree': {
    click: (d) => () => d.onExpandAll?.(),
    enabled: (d) => d.onExpandAll !== undefined,
    viewMenuWindows: ['main'],
  },
  'collapse-all-tree': {
    click: (d) => () => d.onCollapseAll?.(),
    enabled: (d) => d.onCollapseAll !== undefined,
    viewMenuWindows: ['main'],
  },
  'open-github': { click: (d) => () => d.openExternalUrl(OPEN_KNOWLEDGE_GITHUB_URL) },
  'open-docs': { click: (d) => () => d.openExternalUrl(OPEN_KNOWLEDGE_DOCS_URL) },
  'open-discord': { click: (d) => () => d.openExternalUrl(OPEN_KNOWLEDGE_DISCORD_URL) },
  'report-bug': { click: (d) => () => d.onReportBug?.() },
  'send-feedback': { click: (d) => () => d.onSendFeedback?.() },
};

export const MENU_BINDING_IDS: ReadonlySet<string> = new Set(Object.keys(MENU_BINDINGS));

function menuTargetKind(target: EditorActiveTargetSnapshot | undefined): ContextualTargetKind {
  if (target === undefined || target.kind === null) return 'project';
  return target.kind;
}

function menuCommandContext(deps: MenuDeps): CommandContext {
  return {
    hiddenFilesOffered: true,
    host: 'desktop',
    activeTargetKind: menuTargetKind(deps.activeTarget),
    singleFile: deps.singleFileWindow === true,
    terminalCapable: deps.terminalCapable,
    terminalLive: deps.terminalLive === true,
    canExpandAll: deps.canExpandAll ?? true,
    canCollapseAll: deps.canCollapseAll ?? true,
    hasActiveDoc: deps.activeTarget?.kind === 'doc',
    localFs: deps.localFs !== false,
    syncedFolder: deps.syncedFolder === true,
    canEdit: deps.canEdit !== false,
  };
}

function menuEnablementContext(deps: MenuDeps): CommandEnablementContext {
  return {
    canChangeShowHiddenFiles: deps.canChangeShowHiddenFiles === true,
    activeTargetKind: menuTargetKind(deps.activeTarget),
    storeOwnsDocIdentity: deps.storeOwnsDocIdentity === true,
    fileOps: deps.fileOps ?? ALL_FILE_OPS_CAPABILITIES,
  };
}

function menuLeafLabel(
  cmd: CommandIdentity,
  placement: CommandMenuPlacement,
  deps: MenuDeps,
  translate: MenuTranslator,
): string {
  if (placement.menuLabelText !== undefined) return translate(placement.menuLabelText);
  if (cmd.stateToggle) {
    const { stateField, defaultVisible, showKey, hideKey, overrideKey, overrideField } =
      cmd.stateToggle;
    if (overrideKey !== undefined && overrideField !== undefined && deps[overrideField] === true) {
      return MENU_LABELS[overrideKey];
    }
    const visible = deps[stateField] ?? defaultVisible;
    return translate(MENU_LABELS[visible ? hideKey : showKey]);
  }
  if (cmd.placementToggle) {
    const key =
      deps.terminalPlacement === 'right'
        ? cmd.placementToggle.rightKey
        : cmd.placementToggle.bottomKey;
    return translate(MENU_LABELS[key]);
  }
  const key = placement.menuLabelKey ?? cmd.labelKey;
  if (key === undefined) {
    throw new Error(`command ${cmd.id} menu leaf has no resolvable label`);
  }
  return translate(menuLabelForPlatform(key, process.platform));
}

function buildCommandLeaves(
  deps: MenuDeps,
  isMac: boolean,
  translate: MenuTranslator,
): Map<MenuSection, MenuItemConstructorOptions[]> {
  const platform = isMac ? 'mac' : 'other';
  const ctx = menuCommandContext(deps);
  const enablementCtx = menuEnablementContext(deps);
  const { viewMenuWindow } = deps;
  const staged = new Map<MenuSection, Array<{ order: number; item: MenuItemConstructorOptions }>>();
  for (const cmd of COMMAND_IDENTITIES) {
    if (!cmd.menu) continue;
    const binding = MENU_BINDINGS[cmd.id];
    const allowedWindows = binding?.viewMenuWindows;
    const supportedInWindow =
      allowedWindows === undefined ||
      viewMenuWindow === undefined ||
      (viewMenuWindow !== null && allowedWindows.includes(viewMenuWindow));
    for (const placement of cmd.menu) {
      const plat = placement.platform ?? 'all';
      if (plat !== 'all' && plat !== platform) continue;
      if (binding?.present && !binding.present(deps)) continue;
      const commandCtx =
        binding?.offeredInSingleFileWindows === true ? { ...ctx, singleFile: false } : ctx;
      if (commandCtx.singleFile && cmd.availability.singleFileHidden === true) continue;
      const available = evaluateCommandAvailability(cmd.availability, commandCtx);
      const depWired = binding?.enabled ? binding.enabled(deps) : true;
      const servable = evaluateCommandEnabled(cmd.availability, enablementCtx);
      const label = menuLeafLabel(cmd, placement, deps, translate);
      const item: MenuItemConstructorOptions = {
        label: placement.ellipsis ? `${label}…` : label,
      };
      const click = binding?.click?.(deps);
      if (click !== undefined) item.click = click;
      if (placement.accelerator !== undefined) item.accelerator = placement.accelerator;
      if (placement.checkbox === true) {
        item.type = 'checkbox';
        item.checked = binding?.checked ? binding.checked(deps) : false;
      }
      if (placement.smartHide === true) {
        item.visible = available;
      }
      item.enabled =
        (placement.smartHide === true || available) && depWired && servable && supportedInWindow;
      const list = staged.get(placement.section) ?? [];
      list.push({ order: placement.order, item });
      staged.set(placement.section, list);
    }
  }
  const result = new Map<MenuSection, MenuItemConstructorOptions[]>();
  for (const [section, entries] of staged) {
    entries.sort((a, b) => a.order - b.order);
    result.set(
      section,
      entries.map((e) => e.item),
    );
  }
  return result;
}

function withTrailingSep(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.length > 0 ? [...items, { type: 'separator' as const }] : [];
}

function withLeadingSep(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.length > 0 ? [{ type: 'separator' as const }, ...items] : [];
}

export function buildMenuTemplate(deps: MenuDeps): MenuItemConstructorOptions[] {
  const isMac = process.platform === 'darwin';
  const translate = deps.translate ?? translateEnglish;
  const leaves = buildCommandLeaves(deps, isMac, translate);
  const leafOf = (section: MenuSection): MenuItemConstructorOptions[] => leaves.get(section) ?? [];

  const roleItem = <T extends MenuItemConstructorOptions['role'] & string>(
    role: T,
  ): MenuItemConstructorOptions => {
    const source = roleLabelSource(role, isMac);
    if (source === undefined) return { role };
    return { role, label: translate(source, { appName: deps.appName }) };
  };

  const historyItem = (
    role: 'undo' | 'redo',
    accelerator: string,
    perform: (() => void) | undefined,
  ): MenuItemConstructorOptions => {
    if (perform === undefined) return roleItem(role);
    const { label } = roleItem(role);
    return { label, accelerator, click: () => perform() };
  };

  const zoomItem = (zoom: WindowZoom): MenuItemConstructorOptions => {
    const { label } = roleItem(zoom);
    return { label, accelerator: WINDOW_ZOOM_ACCELERATORS[zoom], click: () => deps.onZoom(zoom) };
  };

  const reloadItem = (
    label: string,
    accelerator: string,
    reload: WindowReload,
  ): MenuItemConstructorOptions => ({
    label: translate(label),
    accelerator,
    enabled: deps.onReload !== undefined,
    click: () => deps.onReload?.(reload),
  });

  const recentRows: MenuItemConstructorOptions[] = (deps.getRecentBrains?.() ?? [])
    .slice(0, 10)
    .map((row) => ({
      label: row.name,
      click: () => deps.openRecentBrain?.(row.brain),
    }));
  const recentSubmenu: MenuItemConstructorOptions[] =
    recentRows.length === 0
      ? [{ label: translate(NATIVE_MENU_LABELS.noRecentBrains), enabled: false }]
      : [
          ...recentRows,
          { type: 'separator' as const },
          {
            label: translate(NATIVE_MENU_LABELS.clearMenu),
            click: () => deps.clearRecentBrains?.(),
          },
        ];

  const recentFiles = deps.getRecentFiles?.() ?? [];
  const recentFilesSubmenu: MenuItemConstructorOptions[] =
    recentFiles.length === 0
      ? [{ label: translate(NATIVE_MENU_LABELS.noRecentFiles), enabled: false }]
      : [
          ...recentFiles.slice(0, 10).map((row) => ({
            label: row.name,
            sublabel: row.path,
            click: () => {
              void deps.openEphemeralFile?.(row.path);
            },
          })),
          { type: 'separator' as const },
          {
            label: translate(NATIVE_MENU_LABELS.clearMenu),
            click: () => deps.clearRecentFiles?.(),
          },
        ];

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: deps.appName,
            submenu: [
              roleItem('about'),
              { type: 'separator' as const },
              ...withTrailingSep(leafOf('app-updates')),
              ...leafOf('app-settings'),
              { type: 'separator' as const },
              roleItem('services'),
              { type: 'separator' as const },
              roleItem('hide'),
              roleItem('hideOthers'),
              roleItem('unhide'),
              { type: 'separator' as const },
              ...withTrailingSep(leafOf('app-uninstall')),
              roleItem('quit'),
            ],
          },
        ]
      : []),

    {
      label: translate(NATIVE_MENU_LABELS.menuFile),
      submenu: [
        ...leafOf('file-create'),
        { type: 'separator' },
        {
          label: translate(NATIVE_MENU_LABELS.recentBrain),
          submenu: recentSubmenu,
        },
        ...(deps.getRecentFiles !== undefined && deps.localFs !== false
          ? [
              {
                label: translate(NATIVE_MENU_LABELS.recentFiles),
                submenu: recentFilesSubmenu,
              },
            ]
          : []),
        ...leafOf('file-project'),
        { type: 'separator' },
        ...leafOf('file-item'),
        { type: 'separator' },
        ...leafOf('file-reveal'),
        {
          label: translate(MENU_LABELS.copyPath),
          enabled: deps.onCopyFullPath !== undefined || deps.onCopyRelativePath !== undefined,
          submenu: leafOf('file-copy-path'),
        },
        { type: 'separator' },
        ...withTrailingSep(leafOf('file-integrations')),
        ...withTrailingSep(leafOf('file-settings')),
        ...leafOf('file-close'),
        ...(isMac ? [] : [roleItem('quit')]),
      ],
    },

    {
      label: translate(NATIVE_MENU_LABELS.menuEdit),
      submenu: [
        historyItem('undo', 'CmdOrCtrl+Z', deps.onUndo),
        historyItem(
          'redo',
          process.platform === 'win32' ? 'Control+Y' : 'Shift+CmdOrCtrl+Z',
          deps.onRedo,
        ),
        { type: 'separator' },
        roleItem('cut'),
        roleItem('copy'),
        roleItem('paste'),
        roleItem('selectAll'),
        { type: 'separator' },
        ...leafOf('edit-spell'),
      ],
    },

    {
      label: translate(NATIVE_MENU_LABELS.menuView),
      submenu: [
        ...leafOf('view-history'),
        { type: 'separator' as const },
        reloadItem(NATIVE_MENU_LABELS.roleReload, 'CmdOrCtrl+R', 'reload'),
        reloadItem(
          NATIVE_MENU_LABELS.roleForceReload,
          'Shift+CmdOrCtrl+R',
          'reload-ignoring-cache',
        ),
        ...(deps.showDevToolsMenu
          ? ([roleItem('toggleDevTools')] satisfies MenuItemConstructorOptions[])
          : []),
        ...(deps.onToggleSimulateOffline
          ? ([
              {
                id: 'simulate-offline',
                type: 'checkbox',
                label: translate(NATIVE_MENU_LABELS.simulateOffline),
                checked: deps.simulateOfflineChecked === true,
                click: () => deps.onToggleSimulateOffline?.(),
              },
            ] satisfies MenuItemConstructorOptions[])
          : []),
        { type: 'separator' as const },
        ...leafOf('view-panels'),
        { type: 'separator' },
        ...leafOf('view-visibility'),
        { type: 'separator' },
        ...leafOf('view-tree'),
        { type: 'separator' },
        zoomItem('resetZoom'),
        zoomItem('zoomIn'),
        zoomItem('zoomOut'),
        { type: 'separator' },
        roleItem('togglefullscreen'),
      ],
    },

    {
      label: translate(NATIVE_MENU_LABELS.menuTerminal),
      submenu: leafOf('terminal'),
    },

    {
      label: translate(NATIVE_MENU_LABELS.menuWindow),
      submenu: [
        ...withTrailingSep(leafOf('window')),
        roleItem('minimize'),
        ...(isMac
          ? ([
              roleItem('zoom'),
              { type: 'separator' as const },
              roleItem('front'),
            ] satisfies MenuItemConstructorOptions[])
          : ([{ ...roleItem('close'), accelerator: '' }] satisfies MenuItemConstructorOptions[])),
      ],
    },

    {
      label: translate(NATIVE_MENU_LABELS.menuHelp),
      submenu: [
        ...leafOf('help-links'),
        ...withLeadingSep(leafOf('help-updates')),
        ...(isMac ? [] : [{ type: 'separator' as const }, roleItem('about')]),
      ],
    },
  ];

  return template;
}

export interface NewWindowMenuDeps {
  readonly onNewWindow: () => void;
  readonly translate?: MenuTranslator;
}

export function buildDockMenuTemplate(deps: NewWindowMenuDeps): MenuItemConstructorOptions[] {
  const translate = deps.translate ?? translateEnglish;
  return [{ label: translate(MENU_LABELS.newWindow), click: () => deps.onNewWindow() }];
}

export function buildWindowsTaskbarTasks(input: {
  readonly execPath: string;
  readonly translate?: MenuTranslator;
}): Task[] {
  const title = (input.translate ?? translateEnglish)(MENU_LABELS.newWindow);
  return [
    {
      program: input.execPath,
      arguments: NEW_WINDOW_ARGUMENT,
      title,
      description: title,
      iconPath: input.execPath,
      iconIndex: 0,
    },
  ];
}

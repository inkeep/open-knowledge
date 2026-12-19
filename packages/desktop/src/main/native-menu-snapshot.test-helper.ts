import type { MenuItemConstructorOptions } from 'electron';
import { buildMenuTemplate, type MenuDeps } from './menu.ts';
import type {
  NativeMenu,
  NativeMenuEntry,
  NativeMenuWindowState,
} from './native-menu-window-state.test-helper.ts';
import { buildViewMenuStateDeps } from './view-menu-state.ts';

function entriesOf(items: readonly MenuItemConstructorOptions[]): NativeMenuEntry[] {
  return items
    .filter((item) => item.type !== 'separator' && item.visible !== false)
    .map((item) => ({
      label: typeof item.label === 'string' ? item.label : null,
      role: typeof item.role === 'string' ? item.role : null,
      enabled: item.enabled !== false,
      checkbox: item.type === 'checkbox',
      submenu: Array.isArray(item.submenu) ? entriesOf(item.submenu) : null,
    }));
}

function brainWindowDeps(window: NativeMenuWindowState): MenuDeps {
  const noop = () => {};
  return {
    appName: 'OpenKnowledge',
    showDevToolsMenu: window.showDevToolsMenu,
    terminalCapable: window.terminalCapable,
    localFs: true,
    syncedFolder: false,
    dialog: {} as MenuDeps['dialog'],
    errorDialogParent: () => null,
    onNewWindow: noop,
    onOpenFolder: noop,
    getRecentBrains: () => [],
    openRecentBrain: noop,
    clearRecentBrains: noop,
    openEphemeralFile: async () => {},
    getRecentFiles: () => window.recentFiles ?? [],
    clearRecentFiles: noop,
    openExternalUrl: noop,
    reconfigureMcpWiring: window.canReconfigureMcpWiring ? noop : undefined,
    openSettings: noop,
    onReportBug: noop,
    onSendFeedback: noop,
    onCheckForUpdates: window.canCheckForUpdates ? noop : undefined,
    onUninstall: undefined,
    onReload: noop,
    onZoom: noop,
    onNavigateBack: noop,
    onNavigateForward: noop,
    noteWindow: false,
    singleFileWindow: false,
    activeTarget: window.activeTarget,
    onOpenInNewWindow: noop,
    storeOwnsDocIdentity: true,
    canEdit: true,
    onNewFile: noop,
    onNewFolder: noop,
    onNewProject: noop,
    onRename: noop,
    onDuplicate: noop,
    onMoveToTrash: noop,
    onCloseActiveTabOrWindow: noop,
    onRevealInFinder: noop,
    onSendToAi: noop,
    onCopyFullPath: noop,
    onCopyRelativePath: noop,
    ...buildViewMenuStateDeps(window.viewMenuState, noop),
    viewMenuWindow: window.windowKind,
    onNewTerminalWindow: window.canOpenTerminalWindow ? noop : undefined,
    spellCheckEnabled: window.spellCheckEnabled,
    onToggleSpellCheck: window.canChangeSpellCheck ? noop : undefined,
    ...(window.simulatedOffline === undefined
      ? {}
      : { simulateOfflineChecked: window.simulatedOffline, onToggleSimulateOffline: noop }),
  };
}

export function nativeMenuSnapshot(window: NativeMenuWindowState): readonly NativeMenu[] {
  const deps = brainWindowDeps(window);
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: window.platform, configurable: true });
  try {
    return buildMenuTemplate(deps).map((menu) => ({
      label: typeof menu.label === 'string' ? menu.label : '',
      items: Array.isArray(menu.submenu) ? entriesOf(menu.submenu) : [],
    }));
  } finally {
    Object.defineProperty(process, 'platform', { value: original, configurable: true });
  }
}

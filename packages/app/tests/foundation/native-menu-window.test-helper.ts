import type { OkMenuRendererSnapshot } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { NativeMenuWindowState } from '../../../desktop/src/main/native-menu-window-state.test-helper.ts';

export type Platform = NativeMenuWindowState['platform'];

export type WindowOverrides = Partial<Omit<NativeMenuWindowState, 'platform' | 'viewMenuState'>> & {
  readonly terminalPlacement?: 'bottom' | 'right';
  readonly terminalLive?: boolean;
  readonly agentPanelVisible?: boolean;
  readonly hasEditorSelection?: boolean;
};

export function brainWindow(
  platform: Platform,
  overrides: WindowOverrides = {},
): NativeMenuWindowState {
  const {
    terminalPlacement = 'bottom',
    terminalLive = true,
    agentPanelVisible = false,
    hasEditorSelection = false,
    ...rest
  } = overrides;
  return {
    platform,
    windowKind: 'main',
    mcpLauncher: 'standard',
    terminalCapable: true,
    canOpenTerminalWindow: true,
    showDevToolsMenu: true,
    canCheckForUpdates: true,
    canReconfigureMcpWiring: true,
    simulatedOffline: false,
    canChangeSpellCheck: true,
    spellCheckEnabled: true,
    activeTarget: { kind: 'doc', identifier: storedDocumentPath('notes/today.md') },
    ...rest,
    viewMenuState: {
      editorMenuEnabled: true,
      showHiddenFiles: false,
      canChangeShowHiddenFiles: true,
      canExpandAll: true,
      canCollapseAll: true,
      sidebarVisible: true,
      docPanelVisible: true,
      terminalVisible: false,
      terminalPlacement,
      terminalLive,
      agentPanelVisible,
      hasEditorSelection,
    },
  };
}

export function rendererSnapshot({
  platform: _platform,
  windowKind: _windowKind,
  mcpLauncher: _mcpLauncher,
  ...window
}: NativeMenuWindowState): OkMenuRendererSnapshot {
  return { ...window, localFs: true };
}

export const AVAILABILITY_CASES = [
  ['a terminal-capable project window with a live terminal', {}],
  ['no project window to open a terminal window for', { canOpenTerminalWindow: false }],
  ['terminal support unavailable at startup', { terminalCapable: false }],
  ['no live terminal to kill', { terminalLive: false }],
  ['the terminal docked on the right', { terminalPlacement: 'right' }],
] as const satisfies readonly (readonly [string, WindowOverrides])[];

export const AGENT_PANEL_CASES = [
  ['a project window with the panel hidden', {}],
  ['a project window with the panel shown', { agentPanelVisible: true }],
  ['a project window with text selected', { agentPanelVisible: true, hasEditorSelection: true }],
  ['a single-file window in Stable or Beta', { windowKind: 'lone-file' }],
  ['a single-file window in Cloud', { windowKind: 'lone-file', mcpLauncher: 'cloud' }],
] as const satisfies readonly (readonly [string, WindowOverrides])[];

export const ACTIVE_TARGET_CASES = [
  ['a project window with a document open', {}],
  [
    'a project window with a folder selected',
    { activeTarget: { kind: 'folder', identifier: 'notes' } },
  ],
  ['a project window with nothing open', { activeTarget: { kind: null } }],
] as const satisfies readonly (readonly [string, WindowOverrides])[];

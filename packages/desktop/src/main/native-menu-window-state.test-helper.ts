import type {
  OkDesktopConfig,
  OkDesktopWindowKind,
  OkMenuRendererSnapshot,
} from '@inkeep/openknowledge-core/desktop-bridge';

export interface NativeMenuWindowState
  extends Omit<OkMenuRendererSnapshot, 'localFs' | 'terminalCapable'> {
  readonly platform: 'linux' | 'win32';
  readonly terminalCapable: boolean;
  readonly windowKind: OkDesktopWindowKind;
  readonly mcpLauncher: NonNullable<OkDesktopConfig['mcpLauncher']>;
}

export interface NativeMenuEntry {
  readonly label: string | null;
  readonly role: string | null;
  readonly enabled: boolean;
  readonly checkbox: boolean;
  readonly submenu: readonly NativeMenuEntry[] | null;
}

export interface NativeMenu {
  readonly label: string;
  readonly items: readonly NativeMenuEntry[];
}

export interface NativeMenuSnapshotModule {
  nativeMenuSnapshot(window: NativeMenuWindowState): readonly NativeMenu[];
}

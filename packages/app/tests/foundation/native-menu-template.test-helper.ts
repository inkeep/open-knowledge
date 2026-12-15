import type { BrowserCommand } from 'vitest/node';
import type {
  NativeMenu,
  NativeMenuSnapshotModule,
  NativeMenuWindowState,
} from '../../../desktop/src/main/native-menu-window-state.test-helper.ts';

declare module 'vitest/browser' {
  interface BrowserCommands {
    nativeMenuTemplate: (window: NativeMenuWindowState) => Promise<readonly NativeMenu[]>;
  }
}

const SNAPSHOT_MODULE = new URL(
  '../../../desktop/src/main/native-menu-snapshot.test-helper.ts',
  import.meta.url,
).href;

export const nativeMenuTemplate: BrowserCommand<[NativeMenuWindowState]> = async (
  _context,
  window,
) => {
  const snapshotModule: NativeMenuSnapshotModule = await import(SNAPSHOT_MODULE);
  return snapshotModule.nativeMenuSnapshot(window);
};

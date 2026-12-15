import type * as snapshotModule from './native-menu-snapshot.test-helper.ts';
import type { NativeMenuSnapshotModule } from './native-menu-window-state.test-helper.ts';

declare const loaded: typeof snapshotModule;

const _asTheBrowserCommandLoadsIt: NativeMenuSnapshotModule = loaded;
void _asTheBrowserCommandLoadsIt;

import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { ViewMenuWindow } from './menu.ts';

export function viewMenuWindowFor(
  focusedKind: OkDesktopWindowKind | null,
  reportedView: WindowView | undefined,
  editorMenuEnabled: boolean,
): ViewMenuWindow | null {
  if (focusedKind !== 'main') return focusedKind;
  const editorWindow = editorMenuEnabled ? 'main' : null;
  if (reportedView === undefined) return editorWindow;
  switch (reportedView.kind) {
    case 'home':
      return 'home';
    case 'signed-out-cloud-brain':
      return null;
    case 'brain':
    case 'other':
      return editorWindow;
    default: {
      const unreachable: never = reportedView;
      return unreachable;
    }
  }
}

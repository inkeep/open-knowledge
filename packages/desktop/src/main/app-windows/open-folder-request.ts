import type { AppWindowId } from './registry.ts';

export interface OpenFolderRequestDeps {
  readonly reportedWindows: () => readonly AppWindowId[];
  readonly onReport: (listener: () => void) => () => void;
  readonly openNewWindow: () => void;
  readonly askToOpenFolder: (window: AppWindowId) => void;
}

export interface OpenFolderRequests {
  request(askingMainWindow: AppWindowId | undefined): void;
  dispose(): void;
}

export function createOpenFolderRequests(deps: OpenFolderRequestDeps): OpenFolderRequests {
  let waiting: (() => void) | null = null;
  const stopWaiting = () => {
    waiting?.();
    waiting = null;
  };
  return {
    request(askingMainWindow) {
      stopWaiting();
      if (askingMainWindow !== undefined) {
        deps.askToOpenFolder(askingMainWindow);
        return;
      }
      const before = new Set(deps.reportedWindows());
      waiting = deps.onReport(() => {
        const opened = deps.reportedWindows().find((window) => !before.has(window));
        if (opened === undefined) return;
        stopWaiting();
        deps.askToOpenFolder(opened);
      });
      deps.openNewWindow();
    },
    dispose: stopWaiting,
  };
}

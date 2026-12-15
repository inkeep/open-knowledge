import { useLayoutEffect, useSyncExternalStore } from 'react';
import { presentedBrainAccessAt, useFileAccess } from '@/cloud-web/file-access';
import { getCloudBrain } from './brain-capabilities';
import { getBrainScope, getShownBrain } from './brain-scope';
import type {
  OkDesktopBridge,
  OkEditorViewMenuStateSnapshot,
  OkMenuRendererSnapshot,
} from './desktop-bridge-types';
import { isEditorWindow } from './note-window-mode';

export type ViewMenuState = Partial<OkEditorViewMenuStateSnapshot> &
  Pick<OkMenuRendererSnapshot, 'terminalCapable'> & { readonly hiddenFilesOffered?: boolean };

let state: ViewMenuState = {};
const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: the desktop window owns this folder-event subscription.
let stopTerminalCapability: (() => void) | null = null;

function desktopBridge(): OkDesktopBridge | null {
  return typeof window === 'undefined' ? null : (window.okDesktop ?? null);
}

// precedent #project-scope-as-one-unit app-wide: counts the editors mounted in this window, whichever brain each shows.
let editorsPresent = 0;
// precedent #project-scope-as-one-unit app-wide: counts the open surfaces over the editor that take its menu away, whichever brain they belong to.
let editorMenuHolds = 0;

function reportEditorMenu(): void {
  const bridge = desktopBridge();
  if (bridge?.windowKind !== 'main') return;
  bridge.editor?.notifyViewMenuStateChanged?.({
    editorMenuEnabled: editorsPresent > 0 && editorMenuHolds === 0,
  });
}

export function useReportEditorMenuPresence(): void {
  useLayoutEffect(() => {
    editorsPresent += 1;
    reportEditorMenu();
    return () => {
      editorsPresent -= 1;
      reportEditorMenu();
    };
  }, []);
}

export function editorMenuWithheld(): boolean {
  return editorMenuHolds > 0;
}

export function useWithholdEditorMenu(withheld: boolean): void {
  useLayoutEffect(() => {
    if (!withheld) return;
    editorMenuHolds += 1;
    reportEditorMenu();
    return () => {
      editorMenuHolds -= 1;
      reportEditorMenu();
    };
  }, [withheld]);
}

function followsCloudFolder(): boolean {
  return isEditorWindow() && getShownBrain()?.kind === 'cloud';
}

function followTerminalCapability(): (() => void) | null {
  const bridge = desktopBridge();
  if (bridge === null || !followsCloudFolder() || bridge.terminal == null) return null;
  const brainUrl = getCloudBrain()?.projectUrl;
  if (brainUrl === undefined) return null;
  let attached = true;
  let newestRequest = 0;
  const refresh = (): void => {
    const request = ++newestRequest;
    void bridge.menu.dispatch({ kind: 'query' }).then(
      (snapshot) => {
        if (!attached || request !== newestRequest) return;
        if (snapshot?.terminalCapable === undefined) {
          console.warn('[view-menu-state] Terminal capability was not returned');
          return;
        }
        if (state.terminalCapable !== snapshot.terminalCapable) {
          setViewMenuState({ terminalCapable: snapshot.terminalCapable });
        }
      },
      (error: unknown) => {
        if (attached && request === newestRequest) {
          console.warn('[view-menu-state] Reading terminal capability failed', error);
        }
      },
    );
  };
  const stop = bridge.cloud.onFolderState((event) => {
    if (event.projectUrl === brainUrl) refresh();
  });
  refresh();
  return () => {
    attached = false;
    stop();
    state = { ...state, terminalCapable: undefined };
  };
}

export function getViewMenuState(): ViewMenuState {
  return state;
}

export function publishHiddenFilesMenuState(
  offered: boolean,
  showHiddenFiles: boolean,
  canChangeShowHiddenFiles: boolean,
): void {
  const report = { showHiddenFiles, canChangeShowHiddenFiles };
  setViewMenuState({ ...report, hiddenFilesOffered: offered });
  desktopBridge()?.editor?.notifyViewMenuStateChanged?.(report);
}

export function setViewMenuState(partial: ViewMenuState): void {
  state = { ...state, ...partial };
  for (const cb of listeners) {
    cb();
  }
}

function subscribeViewMenuState(cb: () => void): () => void {
  listeners.add(cb);
  if (listeners.size === 1) stopTerminalCapability = followTerminalCapability();
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      stopTerminalCapability?.();
      stopTerminalCapability = null;
    }
  };
}

export function __resetViewMenuStateForTests(): void {
  stopTerminalCapability?.();
  stopTerminalCapability = null;
  state = {};
  listeners.clear();
}

export function useViewMenuState(): ViewMenuState {
  return useSyncExternalStore(subscribeViewMenuState, getViewMenuState, getViewMenuState);
}

export function terminalRunsOnThisComputer(bridge: OkDesktopBridge | null): boolean {
  return bridge?.terminal != null && bridge.config.ptyAvailable === true;
}

function terminalAvailableForView(
  bridge: OkDesktopBridge | null,
  snapshot: ViewMenuState,
  fileOnly: boolean,
): boolean {
  if (fileOnly || bridge?.terminal == null) return false;
  const startup = terminalRunsOnThisComputer(bridge);
  return followsCloudFolder() ? (snapshot.terminalCapable ?? startup) : startup;
}

export function terminalAvailable(
  bridge: OkDesktopBridge | null,
  snapshot: ViewMenuState = state,
): boolean {
  const { brainPath } = getBrainScope();
  const fileOnly = brainPath !== null && presentedBrainAccessAt(brainPath)?.kind === 'file';
  return terminalAvailableForView(bridge, snapshot, fileOnly);
}

export function useTerminalAvailable(bridge: OkDesktopBridge | null): boolean {
  const fileOnly = useFileAccess() !== null;
  const getSnapshot = () => terminalAvailableForView(bridge, state, fileOnly);
  return useSyncExternalStore(subscribeViewMenuState, getSnapshot, getSnapshot);
}

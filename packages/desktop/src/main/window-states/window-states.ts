import {
  type BrainIdentity,
  type BrainKey,
  type BrainRef,
  brainKey,
  type CloudPlaceRef,
  identityOf,
  type PlaceRef,
  placeKey,
  placeOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowReport, WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { AppWindowId } from '../app-windows/registry.ts';

export type ShellWindowId = AppWindowId;

export interface ShellWindowState {
  readonly window: ShellWindowId;
  readonly view: WindowView;
  readonly toasts: CloudPlaceRef | null;
  readonly settled?: number;
  readonly page?: string;
  readonly shownThisRun: readonly BrainRef[];
}

export interface BrainShownChange {
  readonly brain: BrainIdentity;
  readonly shown: boolean;
}

export interface ShellWindowStates {
  windows(): readonly ShellWindowState[];
  window(id: ShellWindowId): ShellWindowState | undefined;
  showing(brain: BrainIdentity): readonly ShellWindowId[];
  shownBrains(): readonly BrainRef[];
  onChange(listener: () => void): () => void;
  onBrainShown(listener: (change: BrainShownChange) => void): () => void;
}

export interface ShellWindowStateStore extends ShellWindowStates {
  report(window: ShellWindowId, report: WindowReport): void;
  focused(window: ShellWindowId): void;
  closed(window: ShellWindowId): void;
}

export function shownBrainOf(state: ShellWindowState | undefined): BrainRef | null {
  return state?.view.kind === 'brain' ? state.view.brain : null;
}

function refKey(brain: BrainRef): BrainKey {
  return brainKey(identityOf(brain));
}

function samePlace(a: PlaceRef | null, b: PlaceRef | null): boolean {
  return a === null || b === null ? a === b : placeKey(a) === placeKey(b);
}

function sameBrainRef(a: BrainRef, b: BrainRef): boolean {
  return refKey(a) === refKey(b) && samePlace(placeOf(a), placeOf(b));
}

function sameView(a: WindowView, b: WindowView): boolean {
  switch (a.kind) {
    case 'home':
      return b.kind === 'home' && samePlace(a.place, b.place) && a.name === b.name;
    case 'brain':
      return (
        b.kind === 'brain' &&
        sameBrainRef(a.brain, b.brain) &&
        a.name === b.name &&
        a.path === b.path &&
        a.currentPath === b.currentPath
      );
    case 'signed-out-cloud-brain':
      return b.kind === 'signed-out-cloud-brain' && brainKey(a.brain) === brainKey(b.brain);
    case 'other':
      return (
        b.kind === 'other' &&
        samePlace(a.place, b.place) &&
        a.waitsForBrain?.server === b.waitsForBrain?.server &&
        a.waitsForBrain?.path === b.waitsForBrain?.path &&
        a.showsBrainAt?.server === b.showsBrainAt?.server &&
        a.showsBrainAt?.path === b.showsBrainAt?.path &&
        a.settings === b.settings
      );
  }
}

function sameReport(state: ShellWindowState, report: WindowReport): boolean {
  return (
    sameView(state.view, report.view) &&
    samePlace(state.toasts, report.toasts) &&
    state.settled === report.settled &&
    state.page === report.page
  );
}

function withShown(shown: readonly BrainRef[], view: WindowView): readonly BrainRef[] {
  if (view.kind !== 'brain') return shown;
  const key = refKey(view.brain);
  return [view.brain, ...shown.filter((brain) => refKey(brain) !== key)];
}

export function createShellWindowStates(): ShellWindowStateStore {
  const states = new Map<ShellWindowId, ShellWindowState>();
  let focusOrder: readonly ShellWindowId[] = [];
  const changeListeners = new Set<() => void>();
  const shownListeners = new Set<(change: BrainShownChange) => void>();

  const ordered = (): readonly ShellWindowState[] => {
    const rank = (id: ShellWindowId) => {
      const at = focusOrder.indexOf(id);
      return at === -1 ? focusOrder.length : at;
    };
    return [...states.values()].sort((a, b) => rank(a.window) - rank(b.window));
  };

  const presence = (): Map<BrainKey, BrainIdentity> => {
    const shown = new Map<BrainKey, BrainIdentity>();
    for (const state of states.values()) {
      const brain = shownBrainOf(state);
      if (brain !== null) shown.set(refKey(brain), identityOf(brain));
    }
    return shown;
  };

  const change = (write: () => void) => {
    const before = presence();
    write();
    const after = presence();
    for (const listener of changeListeners) listener();
    for (const [key, brain] of before)
      if (!after.has(key)) for (const listener of shownListeners) listener({ brain, shown: false });
    for (const [key, brain] of after)
      if (!before.has(key)) for (const listener of shownListeners) listener({ brain, shown: true });
  };

  return {
    windows: ordered,
    window: (id) => states.get(id),
    showing(brain) {
      const key = brainKey(brain);
      return ordered()
        .filter((state) => {
          const shown = shownBrainOf(state);
          return shown !== null && refKey(shown) === key;
        })
        .map((state) => state.window);
    },
    shownBrains() {
      const shown = new Map<BrainKey, BrainRef>();
      for (const state of ordered()) {
        const brain = shownBrainOf(state);
        if (brain !== null && !shown.has(refKey(brain))) shown.set(refKey(brain), brain);
      }
      return [...shown.values()];
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    onBrainShown(listener) {
      shownListeners.add(listener);
      return () => shownListeners.delete(listener);
    },
    report(window, report) {
      const current = states.get(window);
      if (current !== undefined && sameReport(current, report)) return;
      change(() => {
        states.set(window, {
          window,
          view: report.view,
          toasts: report.toasts,
          ...(report.settled === undefined ? {} : { settled: report.settled }),
          ...(report.page === undefined ? {} : { page: report.page }),
          shownThisRun: withShown(current?.shownThisRun ?? [], report.view),
        });
      });
    },
    focused(window) {
      if (focusOrder[0] === window) return;
      const next = [window, ...focusOrder.filter((held) => held !== window)];
      if (!states.has(window)) {
        focusOrder = next;
        return;
      }
      change(() => {
        focusOrder = next;
      });
    },
    closed(window) {
      focusOrder = focusOrder.filter((held) => held !== window);
      if (!states.has(window)) return;
      change(() => {
        states.delete(window);
      });
    },
  };
}

import type {
  WindowTarget,
  WindowTargetDelivery,
  WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import {
  type AppWindowHandle,
  type AppWindowId,
  createAppWindowRegistry,
} from '../app-windows/registry.ts';
import { type AppState, emptyState, type PersistedWindowBounds } from '../state-store.ts';
import {
  createLandingCore,
  type SavedLoneFile,
  type SavedNoteWindow,
  type WindowPlacementRequest,
} from './landing.ts';

export const FRAME: PersistedWindowBounds = {
  x: 10,
  y: 20,
  width: 1000,
  height: 700,
  isMaximized: false,
  isFullScreen: false,
};

export const APP_ADDRESS = 'ok-app://localhost/';

export type WindowEvent =
  | { readonly kind: 'open'; readonly id: number; readonly target: WindowTarget | null }
  | {
      readonly kind: 'send';
      readonly id: number;
      readonly target: WindowTarget;
      readonly delivery: number;
    }
  | { readonly kind: 'start'; readonly id: number; readonly target: WindowTarget }
  | { readonly kind: 'raise'; readonly id: number };

export interface PageWindow extends AppWindowHandle {
  url: string;
  destroyed: boolean;
}

export function pageWindow(id: number, events: WindowEvent[]): PageWindow {
  const window: PageWindow = {
    id,
    url: '',
    destroyed: false,
    isDestroyed: () => window.destroyed,
    webContents: {
      id: 1000 + id,
      getURL: () => window.url,
      isDestroyed: () => window.destroyed,
      send: (channel, payload) => {
        if (channel === 'ok:landing:target') {
          const { target, delivery } = payload as WindowTargetDelivery;
          events.push({ kind: 'send', id, target, delivery });
        }
      },
    },
  };
  return window;
}

export function landingRig(initial: AppState = emptyState()) {
  let state = initial;
  let nextId = 1;
  const { registry, add, closed } = createAppWindowRegistry<PageWindow>();
  const pages = new Map<number, PageWindow>();
  const views = new Map<number, WindowView>();
  const settled = new Map<number, number>();
  const loads = new Map<number, number>();
  const reportedFrom = new Map<number, string>();
  const frames = new Map<number, PersistedWindowBounds>([[1, FRAME]]);
  const viewListeners = new Set<() => void>();
  const viewsChanged = () => {
    for (const listener of viewListeners) listener();
  };
  const focusOrder: number[] = [];
  const events: WindowEvent[] = [];
  const opened: { id: number; target: WindowTarget | null; placement: WindowPlacementRequest }[] =
    [];
  const raised: number[] = [];
  const loneFilesOpened: { path: string; placement: WindowPlacementRequest }[] = [];
  const notesRestored: SavedNoteWindow[][] = [];
  const openLoneFiles: SavedLoneFile[] = [];
  const openNotes: SavedNoteWindow[] = [];
  const id = (n: number) => n as AppWindowId;

  const core = createLandingCore<number>({
    windows: {
      mainWindows: () => registry.windows().map((window) => window.id),
      openMain: (target, placement) => {
        const page = pageWindow(nextId, events);
        nextId += 1;
        pages.set(page.id, page);
        add(page, 'main', target);
        opened.push({ id: page.id, target, placement });
        events.push({ kind: 'open', id: page.id, target });
        return page.id;
      },
      handTarget: (window, target, delivery) => {
        const handed = registry.handTarget(id(window), target, delivery);
        if (handed === 'start') events.push({ kind: 'start', id: window, target });
        return handed;
      },
      bringToFront: (window) => {
        raised.push(window);
        events.push({ kind: 'raise', id: window });
      },
      boundsOf: (window) => frames.get(window) ?? null,
    },
    others: {
      loneFiles: () => openLoneFiles,
      openLoneFile: async (path, placement) => {
        loneFilesOpened.push({ path, placement });
      },
      noteWindows: () => openNotes,
      restoreNoteWindows: (notes) => {
        notesRestored.push([...notes]);
      },
    },
    views: {
      window: (window) => {
        const view = views.get(window);
        if (view === undefined) return undefined;
        const heard = settled.get(window);
        const page = reportedFrom.get(window) ?? 'page-0';
        return heard === undefined ? { view, page } : { view, settled: heard, page };
      },
      windows: () =>
        focusOrder.flatMap((window) => {
          const view = views.get(window);
          return view === undefined ? [] : [{ window, view }];
        }),
      onChange: (listener) => {
        viewListeners.add(listener);
        return () => viewListeners.delete(listener);
      },
    },
    state: {
      read: () => state,
      write: (next) => {
        state = next;
      },
    },
  });

  const load = (window: number): WindowTarget | null => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    page.url = APP_ADDRESS;
    loads.set(window, (loads.get(window) ?? 0) + 1);
    core.pageStarted(window);
    return registry.takeStartTarget(id(window));
  };

  const report = (window: number, view: WindowView, settledDelivery?: number) => {
    if (pages.get(window)?.url !== APP_ADDRESS) load(window);
    views.set(window, view);
    reportedFrom.set(window, `page-${loads.get(window) ?? 0}`);
    if (settledDelivery === undefined) settled.delete(window);
    else settled.set(window, settledDelivery);
    const at = focusOrder.indexOf(window);
    if (at !== -1) focusOrder.splice(at, 1);
    focusOrder.unshift(window);
    viewsChanged();
  };

  const destroy = (window: number) => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    page.destroyed = true;
  };

  const close = (window: number) => {
    views.delete(window);
    const focused = focusOrder.indexOf(window);
    if (focused !== -1) focusOrder.splice(focused, 1);
    closed(id(window));
    core.windowClosed(window);
    viewsChanged();
  };

  const sent = () =>
    events.flatMap((event) =>
      event.kind === 'send' ? [{ id: event.id, target: event.target }] : [],
    );

  const lastDelivery = (window: number): number => {
    const delivered = events.findLast((event) => event.kind === 'send' && event.id === window);
    if (delivered?.kind !== 'send') throw new Error(`window ${window} was sent no target`);
    return delivered.delivery;
  };

  return {
    registry,
    core,
    load,
    report,
    destroy,
    close,
    events,
    opened,
    sent,
    lastDelivery,
    frames,
    raised,
    loneFilesOpened,
    notesRestored,
    openLoneFiles,
    openNotes,
    state: () => state,
  };
}

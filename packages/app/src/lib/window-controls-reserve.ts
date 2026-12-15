interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean;
  getTitlebarAreaRect(): { readonly x: number; readonly width: number };
}

declare global {
  interface Navigator {
    readonly windowControlsOverlay?: WindowControlsOverlay;
  }
}

interface WindowControlsHost {
  readonly navigator: Pick<Navigator, 'windowControlsOverlay'>;
  readonly innerWidth: number;
  readonly document: { readonly documentElement: HTMLElement };
  addEventListener(type: 'resize', listener: () => void, options: AddEventListenerOptions): void;
}

const RESERVE_RIGHT = '--ok-titlebar-reserve-right';

// precedent #project-scope-as-one-unit app-wide: this window's caption-button reserve, which follows the window's geometry, not the open project
let currentReserve = 0;
const listeners = new Set<() => void>();

function publish(reserve: number): void {
  if (reserve === currentReserve) return;
  currentReserve = reserve;
  for (const listener of listeners) listener();
}

export function subscribeWindowControlsReserve(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readWindowControlsReserve(): number {
  return currentReserve;
}

export function installWindowControlsReserve(host: WindowControlsHost = window): () => void {
  const overlay = host.navigator.windowControlsOverlay;
  if (overlay === undefined) return () => {};
  const root = host.document.documentElement;
  const apply = () => {
    const area = overlay.visible ? overlay.getTitlebarAreaRect() : null;
    const reserve = area === null ? 0 : host.innerWidth - area.x - area.width;
    root.style.setProperty(RESERVE_RIGHT, `${reserve}px`);
    publish(reserve);
  };
  const controller = new AbortController();
  overlay.addEventListener('geometrychange', apply, { signal: controller.signal });
  host.addEventListener('resize', apply, { signal: controller.signal });
  apply();
  return () => {
    controller.abort();
    root.style.removeProperty(RESERVE_RIGHT);
    publish(0);
  };
}

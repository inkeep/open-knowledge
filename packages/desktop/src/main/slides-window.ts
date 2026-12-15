import type { BrowserWindowLike } from './window-manager.ts';

const SLIDEV_RENDER_STABILITY_MS = 500;

export const SLIDEV_RENDERED_CHECK = `(() => {
  const readySinceKey = '__okSlidevReadySince';
  const slide = document.querySelector('#app [data-slidev-no]');
  const ready =
    slide !== null &&
    !slide.matches('.slidev-slide-loading') &&
    slide.querySelector('.slidev-slide-loading') === null;
  if (!ready) {
    delete window[readySinceKey];
    return false;
  }
  const now = performance.now();
  const readySince = window[readySinceKey];
  if (typeof readySince !== 'number') {
    window[readySinceKey] = now;
    return false;
  }
  return now - readySince >= ${SLIDEV_RENDER_STABILITY_MS};
})()`;
const RENDERER_TIMEOUT_MS = 30_000;
const RENDERER_POLL_INTERVAL_MS = 100;

export interface SlidesWindowChrome {
  readonly titleBarStyle: 'default';
  readonly titleBarOverlay: false;
  readonly trafficLightPosition: undefined;
  readonly transparent: false;
  readonly vibrancy: undefined;
  readonly visualEffectState: undefined;
}

export function slidesWindowChrome(): SlidesWindowChrome {
  return {
    titleBarStyle: 'default',
    titleBarOverlay: false,
    trafficLightPosition: undefined,
    transparent: false,
    vibrancy: undefined,
    visualEffectState: undefined,
  };
}

interface DeckSession {
  setPermissionRequestHandler(
    handler: (contents: unknown, permission: string, callback: (granted: boolean) => void) => void,
  ): void;
  setPermissionCheckHandler(handler: (contents: unknown, permission: string) => boolean): void;
}

const SLIDEV_PRESENTATION_PERMISSIONS: ReadonlySet<string> = new Set([
  'fullscreen',
  'clipboard-sanitized-write',
]);

function slidevPresentationNeeds(permission: string): boolean {
  return SLIDEV_PRESENTATION_PERMISSIONS.has(permission);
}

export type ContainedDeckWindow = BrowserWindowLike & {
  readonly id: number;
  readonly webContents: { readonly session: DeckSession };
};

export function containToDeckOrigin(
  window: ContainedDeckWindow,
  deckOrigin: () => string | undefined,
): void {
  const refuseOffOrigin = (event: { preventDefault: () => void }, url: string): void => {
    let origin: string | null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    if (origin === null || origin !== deckOrigin()) event.preventDefault();
  };
  window.webContents.session.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(slidevPresentationNeeds(permission));
  });
  window.webContents.session.setPermissionCheckHandler((_contents, permission) =>
    slidevPresentationNeeds(permission),
  );
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', refuseOffOrigin);
  window.webContents.on('will-redirect', refuseOffOrigin);
}

export interface WaitForSlidevRendererDeps {
  probe(): Promise<unknown>;
  isProcessAlive(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export type SlidevRendererOutcome =
  | { readonly kind: 'rendered' }
  | { readonly kind: 'process-exited' }
  | { readonly kind: 'timed-out'; readonly lastProbeError?: string };

type TimeoutOutcome<T> =
  | { readonly timedOut: false; readonly value: T }
  | { readonly timedOut: true };

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<TimeoutOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TimeoutOutcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
  });
  try {
    return await Promise.race([
      work.then((value): TimeoutOutcome<T> => ({ timedOut: false, value })),
      timeout,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function waitForSlidevRenderer(
  deps: WaitForSlidevRendererDeps,
): Promise<SlidevRendererOutcome> {
  const deadline = deps.now() + (deps.timeoutMs ?? RENDERER_TIMEOUT_MS);
  const pollIntervalMs = deps.pollIntervalMs ?? RENDERER_POLL_INTERVAL_MS;
  let stopped = false;
  let lastProbeError: string | undefined;

  const poll = async (): Promise<SlidevRendererOutcome> => {
    while (!stopped && deps.isProcessAlive()) {
      try {
        if ((await deps.probe()) === true) return { kind: 'rendered' };
      } catch (err: unknown) {
        lastProbeError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      }
      if (!deps.isProcessAlive()) return { kind: 'process-exited' };
      if (deps.now() >= deadline) return { kind: 'timed-out', lastProbeError };
      await deps.sleep(pollIntervalMs);
    }
    return deps.isProcessAlive()
      ? { kind: 'timed-out', lastProbeError }
      : { kind: 'process-exited' };
  };

  const bounded = await withTimeout(poll(), deps.timeoutMs ?? RENDERER_TIMEOUT_MS);
  stopped = true;
  if (!bounded.timedOut) return bounded.value;
  return deps.isProcessAlive() ? { kind: 'timed-out', lastProbeError } : { kind: 'process-exited' };
}

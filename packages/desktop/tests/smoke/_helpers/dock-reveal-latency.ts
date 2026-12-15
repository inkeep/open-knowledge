import type { Page } from '@playwright/test';

export const DOCK_REVEAL_BUDGET_MS = 2_000;
export const DOCK_REVEAL_WATCH_CEILING_MS = 5_000;

export interface DockRevealSample {
  at: number;
  revealed: boolean;
}

export type DockRevealReading =
  | { readonly revealed: false; readonly reason: string }
  | { readonly revealed: true; readonly elapsedMs: number };

export interface DockRevealSteps {
  armProbe: () => Promise<DockRevealSample>;
  watchForReveal: () => Promise<number>;
  triggerReveal: () => Promise<void>;
}

interface DockRevealWindow extends Window {
  dockRevealWatch?: Promise<number | null>;
}

export function dockRevealProbe([panelId, ceilingMs]: readonly [string, number]): DockRevealSample {
  const isRevealed = (element: Element | null): boolean => {
    if (element === null) return false;
    if (!element.checkVisibility()) return false;
    if (getComputedStyle(element).visibility !== 'visible') return false;
    const box = element.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const revealed = isRevealed(document.getElementById(panelId));
  const at = performance.now();
  if (revealed) return { at, revealed };

  const deadline = at + ceilingMs;
  const { promise, resolve, reject } = Promise.withResolvers<number | null>();
  const stop = () => {
    clearTimeout(timeout);
    cancelAnimationFrame(frame);
  };
  const timeout = setTimeout(() => {
    stop();
    resolve(null);
  }, ceilingMs);
  const sampleFrame = () => {
    try {
      const visible = isRevealed(document.getElementById(panelId));
      const stamp = performance.now();
      if (stamp >= deadline || visible) {
        stop();
        resolve(stamp < deadline ? stamp : null);
        return;
      }
      frame = requestAnimationFrame(sampleFrame);
    } catch (error) {
      stop();
      reject(error);
    }
  };
  let frame = requestAnimationFrame(sampleFrame);
  const renderer: DockRevealWindow = window;
  void promise.catch(() => {});
  renderer.dockRevealWatch = promise;
  return { at, revealed };
}

export function readDockRevealElapsed(armedAt: number, stampedAt: number): DockRevealReading {
  const pending = (reason: string): DockRevealReading => ({ revealed: false, reason });
  if (!Number.isFinite(stampedAt)) {
    return pending(`terminal dock reveal stamped a non-finite mark ${stampedAt}`);
  }
  if (stampedAt < armedAt) {
    return pending(
      `terminal dock reveal stamped ${stampedAt}, before the probe armed at ${armedAt}`,
    );
  }
  return { revealed: true, elapsedMs: stampedAt - armedAt };
}

export async function measureDockRevealMs({
  armProbe,
  watchForReveal,
  triggerReveal,
}: DockRevealSteps): Promise<number> {
  const armed = await armProbe();
  if (armed.revealed) {
    throw new Error(
      'terminal dock was already revealed when the probe was armed, so the toggle revealed nothing',
    );
  }
  if (!Number.isFinite(armed.at)) {
    throw new Error(`dock reveal probe armed at a non-finite mark ${armed.at}`);
  }

  // STOP: the watch has to be polling before the toggle is dispatched. On every platform but darwin the trigger awaits an IPC round trip, and a watch started after it resolves reports that round trip as the reveal, which is the defect this helper exists to remove.
  const settled = watchForReveal().then(
    (stampedAt) => ({ stamped: true, stampedAt }) as const,
    (error: unknown) => ({ stamped: false, error }) as const,
  );
  try {
    await triggerReveal();
  } catch (triggerFailure) {
    void settled.then((abandoned) => {
      if (abandoned.stamped) return;
      const reason =
        abandoned.error instanceof Error ? abandoned.error.message : String(abandoned.error);
      console.warn(`[dock-reveal] terminal dock reveal watch failed: ${reason}`);
    });
    throw triggerFailure;
  }

  const outcome = await settled;
  if (!outcome.stamped) throw outcome.error;
  const reading = readDockRevealElapsed(armed.at, outcome.stampedAt);
  if (!reading.revealed) throw new Error(reading.reason);
  return reading.elapsedMs;
}

export async function armDockRevealProbe(
  page: Pick<Page, 'evaluate'>,
  panelId: string,
  ceilingMs: number,
): Promise<DockRevealSample> {
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0) {
    throw new Error(`armDockRevealProbe needs a finite positive ceiling; received ${ceilingMs}`);
  }
  return page.evaluate(dockRevealProbe, [panelId, ceilingMs] as const);
}

export function takeDockRevealWatch(): Promise<number | null> | undefined {
  const renderer: DockRevealWindow = window;
  const watch = renderer.dockRevealWatch;
  delete renderer.dockRevealWatch;
  return watch;
}

export async function watchForDockReveal(
  readFromEditorWindow: (script: string) => Promise<unknown>,
  panelId: string,
  ceilingMs: number,
): Promise<number> {
  const stamp = await readFromEditorWindow(`(${takeDockRevealWatch.toString()})()`);
  if (stamp === null) {
    throw new Error(
      `terminal dock reveal watch on #${panelId} ended without a stamp inside its ${ceilingMs} ms ceiling`,
    );
  }
  if (typeof stamp !== 'number') {
    throw new Error(`terminal dock reveal watch on #${panelId} has no readable renderer record`);
  }
  return stamp;
}

import { CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY } from '@inkeep/openknowledge-core/bug-report-consent';
import type { OkBugReportScreenshot } from '@inkeep/openknowledge-core/logger-types';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import {
  type BugReportCapture,
  captureBugReport,
  createBugReportController,
} from './bug-report-capture';
import { installPointerPositionTracker } from './pointer-position';

function pageOfWidth(width: number): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = 3;
  const context = canvas.getContext('2d');
  if (context === null) return Promise.resolve(null);
  context.fillStyle = '#3366ff';
  context.fillRect(0, 0, width, 3);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

afterEach(() => {
  Reflect.deleteProperty(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-bug-report-capturing');
});

test('a Cloud page capture that lands after its report closed never reaches the next report', async () => {
  const captures: PromiseWithResolvers<Blob | null>[] = [];
  Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
    snapshot: () => ({ route: '/project', events: [], console: [] }),
    capture: () => {
      const pending = Promise.withResolvers<Blob | null>();
      captures.push(pending);
      return pending.promise;
    },
  });
  const shown: (BugReportCapture | null)[] = [];
  const controller = createBugReportController((capture) => shown.push(capture));
  const until = { timeout: 15_000 };

  controller.start({ launcherBorne: true });
  await vi.waitFor(
    () => expect(shown).toEqual([{ screenshot: null, pointerMarked: false }]),
    until,
  );
  controller.close();
  controller.start({ launcherBorne: true });
  await vi.waitFor(
    () =>
      expect(shown).toEqual([
        { screenshot: null, pointerMarked: false },
        null,
        { screenshot: null, pointerMarked: false },
      ]),
    until,
  );
  expect(captures, 'each report started its own page capture').toHaveLength(2);

  const [first, second] = captures as [
    PromiseWithResolvers<Blob | null>,
    PromiseWithResolvers<Blob | null>,
  ];
  first.resolve(await pageOfWidth(5));
  second.resolve(await pageOfWidth(7));

  await vi.waitFor(() => expect(shown.at(-1)?.screenshot?.width).toBe(7), until);
  expect(shown.map((capture) => capture?.screenshot?.width ?? null)).toEqual([null, null, null, 7]);
  controller.close();
});

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  width: 1200,
  height: 800,
};

const LAUNCHER_FREE = { launcherBorne: false } as const;
const LAUNCHER_BORNE = { launcherBorne: true } as const;

function installCapture(capture: () => Promise<OkBugReportScreenshot | null>): { calls: number } {
  const log = { calls: 0 };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      bugReport: {
        captureScreenshot: () => {
          log.calls += 1;
          return capture();
        },
      },
    },
  });
  return log;
}

function movePointerTo(x: number, y: number): void {
  window.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
}

async function releaseHeldFrames(queued: FrameRequestCallback[]): Promise<void> {
  vi.mocked(window.requestAnimationFrame).mockRestore();
  for (const cb of queued.splice(0)) cb(performance.now());
  await vi.waitFor(() =>
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false),
  );
}

describe('captureBugReport', () => {
  let stopPointerTracking: (() => void) | undefined;

  withAppStylesheet();

  afterEach(() => {
    stopPointerTracking?.();
    stopPointerTracking = undefined;
    for (const marker of document.querySelectorAll('.ok-pointer-marker')) marker.remove();
  });

  test('hides launcher-marked elements and nothing else while the bridge shoots, then restores them', async ({
    onTestFinished,
  }) => {
    const launcher = document.createElement('div');
    launcher.setAttribute('data-bug-report-launcher', '');
    const overlay = document.createElement('div');
    overlay.setAttribute('data-radix-popper-content-wrapper', '');
    document.body.append(launcher, overlay);
    onTestFinished(() => {
      launcher.remove();
      overlay.remove();
    });

    let visibilityAtCapture: { launcher: string; overlay: string } | null = null;
    installCapture(() => {
      visibilityAtCapture = {
        launcher: getComputedStyle(launcher).visibility,
        overlay: getComputedStyle(overlay).visibility,
      };
      return Promise.resolve(SCREENSHOT);
    });

    const result = await captureBugReport(LAUNCHER_BORNE);

    expect(visibilityAtCapture).toEqual({ launcher: 'hidden', overlay: 'visible' });
    expect(result).toEqual({ screenshot: SCREENSHOT, pointerMarked: false });
    await vi.waitFor(() => expect(getComputedStyle(launcher).visibility).toBe('visible'));
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false);
  });

  test('a launcher-free origin keeps launcher-marked menus in the shot', async ({
    onTestFinished,
  }) => {
    const launcher = document.createElement('div');
    launcher.setAttribute('data-bug-report-launcher', '');
    document.body.append(launcher);
    onTestFinished(() => launcher.remove());

    let visibilityAtCapture: string | null = null;
    installCapture(() => {
      visibilityAtCapture = getComputedStyle(launcher).visibility;
      return Promise.resolve(SCREENSHOT);
    });

    await captureBugReport(LAUNCHER_FREE);

    expect(visibilityAtCapture).toBe('visible');
  });

  test('overlapping launcher-borne captures keep launchers hidden until the last one settles', async () => {
    const first = Promise.withResolvers<OkBugReportScreenshot>();
    const second = Promise.withResolvers<OkBugReportScreenshot>();
    const queue = [first.promise, second.promise];
    const log = installCapture(() => queue.shift() ?? Promise.resolve(null));
    const capturing = () => document.documentElement.hasAttribute('data-bug-report-capturing');

    const a = captureBugReport(LAUNCHER_BORNE);
    const b = captureBugReport(LAUNCHER_BORNE);
    await vi.waitFor(() => expect(log.calls).toBe(2));
    first.resolve(SCREENSHOT);
    await a;
    for (let frame = 0; frame < 4; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
    expect(capturing()).toBe(true);
    second.resolve(SCREENSHOT);
    await b;
    await vi.waitFor(() => expect(capturing()).toBe(false));
  });

  test('a launcher-free origin puts the pointer marker in the frame and takes it out afterwards', async () => {
    stopPointerTracking = installPointerPositionTracker();
    movePointerTo(420, 260);

    let markerAtCapture: { left: string; top: string } | null = null;
    installCapture(() => {
      const marker = document.querySelector<HTMLElement>('.ok-pointer-marker');
      markerAtCapture = marker && { left: marker.style.left, top: marker.style.top };
      return Promise.resolve(SCREENSHOT);
    });

    const result = await captureBugReport(LAUNCHER_FREE);

    expect(markerAtCapture).toEqual({ left: '420px', top: '260px' });
    expect(document.querySelector('.ok-pointer-marker')).toBeNull();
    expect(result).toEqual({ screenshot: SCREENSHOT, pointerMarked: true });
  });

  test('a launcher-borne origin draws no marker even with the pointer known', async () => {
    stopPointerTracking = installPointerPositionTracker();
    movePointerTo(500, 300);

    let markersAtCapture = -1;
    installCapture(() => {
      markersAtCapture = document.querySelectorAll('.ok-pointer-marker').length;
      return Promise.resolve(SCREENSHOT);
    });

    const result = await captureBugReport(LAUNCHER_BORNE);

    expect(markersAtCapture).toBe(0);
    expect(result.pointerMarked).toBe(false);
  });

  test('with the pointer never seen, a launcher-free capture draws no marker and says so', async () => {
    stopPointerTracking = installPointerPositionTracker();

    let markersAtCapture = -1;
    installCapture(() => {
      markersAtCapture = document.querySelectorAll('.ok-pointer-marker').length;
      return Promise.resolve(SCREENSHOT);
    });

    const result = await captureBugReport(LAUNCHER_FREE);

    expect(markersAtCapture).toBe(0);
    expect(result).toEqual({ screenshot: SCREENSHOT, pointerMarked: false });
  });

  test('a bridge with no capture resolves empty without touching the document', async () => {
    stopPointerTracking = installPointerPositionTracker();
    movePointerTo(10, 10);
    const observed: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) observed.push(record.type);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      childList: true,
      subtree: true,
    });

    const result = await captureBugReport(LAUNCHER_FREE);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    observer.disconnect();

    expect(result).toEqual({ screenshot: null, pointerMarked: false });
    expect(observed).toEqual([]);
  });

  test('a rejected capture resolves empty and still cleans up', async () => {
    stopPointerTracking = installPointerPositionTracker();
    movePointerTo(80, 90);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let markersAtCapture = -1;
    installCapture(() => {
      markersAtCapture = document.querySelectorAll('.ok-pointer-marker').length;
      return Promise.reject(new Error('capture failed'));
    });

    const result = await captureBugReport(LAUNCHER_FREE);

    expect(markersAtCapture).toBe(1);
    expect(result).toEqual({ screenshot: null, pointerMarked: false });
    expect(document.querySelector('.ok-pointer-marker')).toBeNull();
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false);
    expect(warn).toHaveBeenCalledWith('[bug-report] screenshot capture failed:', expect.any(Error));
  });

  test('a capture that outlives the reveal timeout resolves empty, cleans up, and its late frame is discarded', async () => {
    stopPointerTracking = installPointerPositionTracker();
    movePointerTo(140, 200);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queued: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) =>
      queued.push(cb),
    );
    const pending = Promise.withResolvers<OkBugReportScreenshot>();
    const log = installCapture(() => pending.promise);

    const capturing = captureBugReport(LAUNCHER_FREE);
    for (const cb of queued.splice(0)) cb(performance.now());
    for (const cb of queued.splice(0)) cb(performance.now());
    expect(log.calls).toBe(1);
    await releaseHeldFrames(queued);
    const result = await capturing;

    expect(result).toEqual({ screenshot: null, pointerMarked: false });
    expect(document.querySelector('.ok-pointer-marker')).toBeNull();
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      '[bug-report] screenshot capture did not settle within 1200ms; revealing without one',
    );
    expect(log.calls).toBe(1);
    pending.resolve(SCREENSHOT);
    await pending.promise;
    expect(document.querySelector('.ok-pointer-marker')).toBeNull();
  });

  test('the bridge is called only after a frame showing the capturing state has painted', async () => {
    const queued: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) =>
      queued.push(cb),
    );
    const log = installCapture(() => Promise.resolve(SCREENSHOT));

    const result = captureBugReport(LAUNCHER_BORNE);
    expect(document.documentElement.hasAttribute('data-bug-report-capturing')).toBe(true);
    for (const cb of queued.splice(0)) cb(performance.now());
    expect(log.calls).toBe(0);
    for (const cb of queued.splice(0)) cb(performance.now());
    expect(log.calls).toBe(1);

    expect(await result).toEqual({ screenshot: SCREENSHOT, pointerMarked: false });
    await releaseHeldFrames(queued);
  });

  test('a frame that never arrives before the timeout never reaches the bridge', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queued: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) =>
      queued.push(cb),
    );
    const log = installCapture(() => Promise.resolve(SCREENSHOT));

    const result = await captureBugReport(LAUNCHER_BORNE);
    expect(result.screenshot).toBeNull();
    expect(log.calls).toBe(0);

    for (const cb of queued.splice(0)) cb(performance.now());
    await Promise.resolve();
    expect(log.calls).toBe(0);
    await releaseHeldFrames(queued);
  });
});

describe('createBugReportController', () => {
  function controllerWithLog() {
    const captures: Array<BugReportCapture | null> = [];
    const controller = createBugReportController((capture) => captures.push(capture));
    return { controller, captures };
  }

  test('start captures, runs the dismissal, then opens with the result', async () => {
    const pending = Promise.withResolvers<OkBugReportScreenshot>();
    installCapture(() => pending.promise);
    const shown = vi.fn<(capture: BugReportCapture | null) => void>();
    const controller = createBugReportController(shown);
    const dismiss = vi.fn();

    controller.start(LAUNCHER_BORNE, dismiss);
    expect(shown).not.toHaveBeenCalled();
    pending.resolve(SCREENSHOT);
    await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));

    expect(dismiss).toHaveBeenCalledBefore(shown);
    expect(shown).toHaveBeenCalledWith({ screenshot: SCREENSHOT, pointerMarked: false });
  });

  test('a start while capturing or open is ignored, so the first origin wins', async () => {
    const log = installCapture(() => Promise.resolve(SCREENSHOT));
    const { controller, captures } = controllerWithLog();

    controller.start(LAUNCHER_BORNE);
    controller.start(LAUNCHER_FREE);
    await vi.waitFor(() => expect(captures).toHaveLength(1));
    controller.start(LAUNCHER_FREE);
    for (let frame = 0; frame < 2; frame++)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(log.calls).toBe(1);
    expect(captures).toEqual([{ screenshot: SCREENSHOT, pointerMarked: false }]);
  });

  test('close drops a result that lands afterwards and leaves the next start free to run', async () => {
    const first = Promise.withResolvers<OkBugReportScreenshot>();
    const second = Promise.withResolvers<OkBugReportScreenshot>();
    const queue = [first.promise, second.promise];
    installCapture(() => queue.shift() ?? Promise.resolve(null));
    const { controller, captures } = controllerWithLog();
    const dismissals: string[] = [];

    controller.start(LAUNCHER_BORNE, () => dismissals.push('first'));
    controller.close();
    controller.start(LAUNCHER_BORNE, () => dismissals.push('second'));
    first.resolve(SCREENSHOT);
    second.resolve({ ...SCREENSHOT, width: 1 });
    await vi.waitFor(() => expect(captures.filter((c) => c !== null)).toHaveLength(1));

    expect(dismissals).toEqual(['second']);
    expect(captures.at(-1)).toEqual({
      screenshot: { ...SCREENSHOT, width: 1 },
      pointerMarked: false,
    });
  });
});

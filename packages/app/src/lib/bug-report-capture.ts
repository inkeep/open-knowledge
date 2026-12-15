import {
  type CloudDiagnosticsBridge,
  cloudDiagnosticsBridge,
} from '@inkeep/openknowledge-core/bug-report-consent';
import type { OkBugReportScreenshot } from '@inkeep/openknowledge-core/logger-types';
import { useEffect, useState } from 'react';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';
import { getLastPointerPosition } from '@/lib/pointer-position';

export interface BugReportCapture {
  readonly screenshot: OkBugReportScreenshot | null;
  readonly pointerMarked: boolean;
}

export const BUG_REPORT_NO_CAPTURE: BugReportCapture = Object.freeze({
  screenshot: null,
  pointerMarked: false,
});

const CAPTURING_ATTRIBUTE = 'data-bug-report-capturing';

let launcherHides = 0;

function hideLaunchers(): () => void {
  launcherHides += 1;
  document.documentElement.setAttribute(CAPTURING_ATTRIBUTE, '');
  return () => {
    launcherHides -= 1;
    if (launcherHides === 0) document.documentElement.removeAttribute(CAPTURING_ATTRIBUTE);
  };
}

const LAUNCHER_SELECTOR = '[data-bug-report-launcher]';
const LAUNCHER_LEAVE_TIMEOUT_MS = 1000;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export async function launchersLeft(): Promise<void> {
  await nextFrame();
  await nextFrame();
  const leaving = Array.from(document.querySelectorAll<HTMLElement>(LAUNCHER_SELECTOR)).flatMap(
    (launcher) => launcher.getAnimations?.({ subtree: true }) ?? [],
  );
  await Promise.race([
    Promise.allSettled(leaving.map((animation) => animation.finished)),
    new Promise((resolve) => setTimeout(resolve, LAUNCHER_LEAVE_TIMEOUT_MS)),
  ]);
}

async function showLaunchersOnceTheyLeave(show: () => void): Promise<void> {
  try {
    await launchersLeft();
  } finally {
    show();
  }
}

const CAPTURE_REVEAL_TIMEOUT_MS = 1200;

function markPointerPosition(): (() => void) | null {
  const position = getLastPointerPosition();
  if (position === null) return null;
  const marker = document.createElement('div');
  marker.className = 'ok-pointer-marker';
  marker.setAttribute('aria-hidden', 'true');
  marker.style.left = `${position.x}px`;
  marker.style.top = `${position.y}px`;
  document.body.append(marker);
  return () => marker.remove();
}

interface ScreenshotSource {
  readonly capture: () => Promise<OkBugReportScreenshot | null>;
  readonly framesOnCall: boolean;
}

interface FramedShot {
  readonly screenshot: OkBugReportScreenshot | null;
  readonly landing: Promise<OkBugReportScreenshot | null> | null;
}

function shootAfterPaintedFrame(source: ScreenshotSource): Promise<FramedShot> {
  return new Promise((resolve) => {
    let settled = false;
    let framed: Promise<OkBugReportScreenshot | null> | null = null;
    const settle = (shot: OkBugReportScreenshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(revealTimer);
      resolve({ screenshot: shot, landing: null });
    };
    const revealTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (framed !== null) {
        console.warn(
          `[bug-report] screenshot capture did not settle within ${CAPTURE_REVEAL_TIMEOUT_MS}ms; revealing now and attaching it when it lands`,
        );
        resolve({ screenshot: null, landing: framed });
        return;
      }
      console.warn(
        `[bug-report] screenshot capture did not settle within ${CAPTURE_REVEAL_TIMEOUT_MS}ms; revealing without one`,
      );
      resolve({ screenshot: null, landing: null });
    }, CAPTURE_REVEAL_TIMEOUT_MS);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (settled) return;
        const shot = source.capture().then(
          (screenshot) => screenshot,
          (err: unknown) => {
            console.warn('[bug-report] screenshot capture failed:', err);
            return null;
          },
        );
        if (source.framesOnCall) framed = shot;
        void shot.then(settle);
      });
    });
  });
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function cloudScreenshot(
  bridge: CloudDiagnosticsBridge,
): Promise<OkBugReportScreenshot | null> {
  const blob = await bridge.capture();
  if (blob === null) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    return { dataUrl: await readAsDataUrl(blob), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

function screenshotSource(): ScreenshotSource | null {
  const desktopCapture = window.okDesktop?.bugReport?.captureScreenshot;
  if (typeof desktopCapture === 'function') return { capture: desktopCapture, framesOnCall: false };
  if (window.okDesktop != null) return null;
  const bridge = cloudDiagnosticsBridge(window);
  return bridge === null ? null : { capture: () => cloudScreenshot(bridge), framesOnCall: true };
}

interface StartedCapture {
  readonly capture: BugReportCapture;
  readonly landing: Promise<BugReportCapture> | null;
}

async function startCapture(origin: OkMenuActionOrigin): Promise<StartedCapture> {
  const source = screenshotSource();
  if (source === null) return { capture: BUG_REPORT_NO_CAPTURE, landing: null };
  let showLaunchers: (() => void) | null = null;
  let removePointerMarker: (() => void) | null = null;
  try {
    if (origin.launcherBorne) showLaunchers = hideLaunchers();
    else removePointerMarker = markPointerPosition();
    const marked = removePointerMarker !== null;
    const { screenshot, landing } = await shootAfterPaintedFrame(source);
    return {
      capture: { screenshot, pointerMarked: screenshot !== null && marked },
      landing:
        landing === null
          ? null
          : landing.then((late) => ({ screenshot: late, pointerMarked: late !== null && marked })),
    };
  } finally {
    removePointerMarker?.();
    if (showLaunchers !== null) void showLaunchersOnceTheyLeave(showLaunchers);
  }
}

export async function captureBugReport(origin: OkMenuActionOrigin): Promise<BugReportCapture> {
  return (await startCapture(origin)).capture;
}

type Phase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'capturing'; readonly pending: Promise<StartedCapture> }
  | { readonly kind: 'open'; readonly pending: Promise<StartedCapture> };

const IDLE: Phase = { kind: 'idle' };

export interface BugReportController {
  start(origin: OkMenuActionOrigin, beforeOpen?: () => void): void;
  close(): void;
}

export function createBugReportController(
  onChange: (capture: BugReportCapture | null) => void,
): BugReportController {
  let phase: Phase = IDLE;
  return {
    start(origin, beforeOpen) {
      if (phase.kind !== 'idle') return;
      const pending = startCapture(origin);
      phase = { kind: 'capturing', pending };
      const current = () => phase.kind === 'capturing' && phase.pending === pending;
      void pending.then(
        ({ capture, landing }) => {
          if (!current()) return;
          phase = IDLE;
          beforeOpen?.();
          onChange(capture);
          phase = { kind: 'open', pending };
          if (landing === null) return;
          void landing.then((landed) => {
            if (landed.screenshot === null) return;
            if (phase.kind !== 'open' || phase.pending !== pending) return;
            onChange(landed);
          });
        },
        (err: unknown) => {
          if (current()) phase = IDLE;
          throw err;
        },
      );
    },
    close() {
      phase = IDLE;
      onChange(null);
    },
  };
}

export interface BugReportState extends BugReportController {
  readonly capture: BugReportCapture | null;
}

export function useBugReport(): BugReportState {
  const [capture, setCapture] = useState<BugReportCapture | null>(null);
  const [controller] = useState(() => createBugReportController(setCapture));
  useEffect(() => () => controller.close(), [controller]);
  return { capture, start: controller.start, close: controller.close };
}

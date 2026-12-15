import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  __resetStartupMarksForTest,
  firstContent,
  onFirstContent,
  pageListReady,
  type StartupMarks,
} from './startup-marks';

const globalRef = globalThis as unknown as { window?: { okDesktop?: unknown } };
const HAD_WINDOW = 'window' in globalRef;
const ORIGINAL_WINDOW = globalRef.window;

function win(): { okDesktop?: unknown } {
  globalRef.window ??= {};
  return globalRef.window;
}

function installBridge(): StartupMarks[] {
  const calls: StartupMarks[] = [];
  win().okDesktop = {
    startup: {
      reportMarks: (marks: StartupMarks) => {
        calls.push(marks);
      },
    },
  };
  return calls;
}

function clearBridge(): void {
  delete win().okDesktop;
}

beforeEach(() => {
  __resetStartupMarksForTest();
});

afterEach(() => {
  __resetStartupMarksForTest();
  if (HAD_WINDOW) globalRef.window = ORIGINAL_WINDOW;
  else delete globalRef.window;
});

describe('startup-marks', () => {
  test('reports only once both checkpoints land, with first-content = the later of the two', () => {
    const calls = installBridge();
    pageListReady();
    expect(calls.length).toBe(0);
    firstContent();
    expect(calls.length).toBe(1);
    const { pageListReadyMs, firstContentMs } = calls[0];
    expect(firstContentMs).toBeGreaterThanOrEqual(pageListReadyMs);
  });

  test('first-content is the later of the two regardless of arrival order', () => {
    const calls = installBridge();
    firstContent();
    expect(calls.length).toBe(0);
    pageListReady();
    expect(calls.length).toBe(1);
    const { pageListReadyMs, firstContentMs } = calls[0];
    expect(firstContentMs).toBe(pageListReadyMs);
  });

  test('reports exactly once even if checkpoints fire repeatedly', () => {
    const calls = installBridge();
    pageListReady();
    pageListReady();
    firstContent();
    firstContent();
    pageListReady();
    expect(calls.length).toBe(1);
  });

  test('is a no-op (no throw) when the desktop bridge is absent', () => {
    clearBridge();
    expect(() => {
      pageListReady();
      firstContent();
    }).not.toThrow();
  });

  test('is a no-op when the bridge lacks the startup surface (older host)', () => {
    win().okDesktop = {};
    expect(() => {
      pageListReady();
      firstContent();
    }).not.toThrow();
  });

  test('onFirstContent receives the same marks the desktop bridge gets once both land', () => {
    const calls = installBridge();
    let received: StartupMarks | undefined;
    onFirstContent((marks) => {
      received = marks;
    });
    pageListReady();
    expect(received).toBeUndefined();
    firstContent();
    expect(received).toEqual(calls[0]);
  });

  test('onFirstContent fires immediately with both marks if first-content already reached', () => {
    const calls = installBridge();
    pageListReady();
    firstContent();
    let received: StartupMarks | undefined;
    onFirstContent((marks) => {
      received = marks;
    });
    expect(received).toEqual(calls[0]);
  });
});

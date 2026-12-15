import type { AppWindowEntry } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type BrainWindow, brainWindowEntry, createOpenBrainsReporter } from './open-brains.ts';

const REPORT_DELAY_MS = 100;

const KB_ID = '3d6f2a1e-8b7c-4d5e-9f01-23456789abcd';

const local = (path: string): BrainWindow => ({ projectPath: path });

const cloud = (brainId: string): BrainWindow => ({
  projectPath: `https://cloud.example/projects/${brainId}`,
  cloud: { origin: 'https://cloud.example', projectId: brainId },
});

const NOTES = local('/Users/me/notes');
const IDEAS = local('/Users/me/ideas');
const KB = cloud(KB_ID);

const NOTES_ENTRY: AppWindowEntry = { kind: 'local', path: '/Users/me/notes' };
const IDEAS_ENTRY: AppWindowEntry = { kind: 'local', path: '/Users/me/ideas' };
const KB_ENTRY: AppWindowEntry = { kind: 'cloud', origin: 'https://cloud.example', brainId: KB_ID };

function rig(initial: readonly BrainWindow[] = []) {
  let windows = [...initial];
  const reports: (readonly AppWindowEntry[])[] = [];
  const reporter = createOpenBrainsReporter({
    windows: () => windows,
    report: (brains) => reports.push(brains),
    delayMs: REPORT_DELAY_MS,
  });
  return {
    reporter,
    reports,
    open(window: BrainWindow) {
      windows = [...windows, window];
      reporter.changed();
    },
    close(window: BrainWindow) {
      windows = windows.filter((entry) => entry !== window);
      reporter.changed();
    },
    settle: () => vi.advanceTimersByTime(REPORT_DELAY_MS),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('a local window is reported by the path it opened, a Cloud window by its origin and id, and a single-file window not at all', () => {
  expect(brainWindowEntry(NOTES)).toEqual(NOTES_ENTRY);
  expect(brainWindowEntry(KB)).toEqual(KB_ENTRY);
  expect(brainWindowEntry({ ...local('/Users/me/inbox'), ephemeral: { pid: 1 } })).toBeNull();
});

test('opening windows reports them once the burst settles, most recently focused first', () => {
  const app = rig();
  app.open(NOTES);
  app.open(KB);
  app.reporter.focused(NOTES);
  app.reporter.focused(KB);
  expect(app.reports).toEqual([]);
  app.settle();
  expect(app.reports).toEqual([[KB_ENTRY, NOTES_ENTRY]]);
  app.reporter.focused(NOTES);
  app.settle();
  expect(app.reports.at(-1)).toEqual([NOTES_ENTRY, KB_ENTRY]);
});

test('a window never focused comes after the focused ones, in the order it opened', () => {
  const app = rig([NOTES, IDEAS, KB]);
  app.reporter.focused(KB);
  app.settle();
  expect(app.reports).toEqual([[KB_ENTRY, NOTES_ENTRY, IDEAS_ENTRY]]);
});

test('closing a window reports the rest, and closing the last reports none', () => {
  const app = rig();
  app.open(NOTES);
  app.reporter.focused(NOTES);
  app.open(IDEAS);
  app.reporter.focused(IDEAS);
  app.settle();
  app.close(IDEAS);
  app.settle();
  app.close(NOTES);
  app.settle();
  expect(app.reports).toEqual([[IDEAS_ENTRY, NOTES_ENTRY], [NOTES_ENTRY], []]);
});

test('a focus that changes nothing sends nothing, and a window focused while it loads keeps its place once it opens', () => {
  const app = rig([NOTES]);
  app.reporter.focused(NOTES);
  app.settle();
  app.reporter.focused(NOTES);
  app.settle();
  expect(app.reports).toEqual([[NOTES_ENTRY]]);
  app.reporter.focused(IDEAS);
  app.settle();
  app.open(IDEAS);
  app.settle();
  expect(app.reports.at(-1)).toEqual([IDEAS_ENTRY, NOTES_ENTRY]);
});

test('focus moving between windows without a pause still reports within the delay', () => {
  const windows = [NOTES, IDEAS, KB];
  const app = rig(windows);
  for (let step = 0; step < 10; step++) {
    app.reporter.focused(windows[step % windows.length] ?? NOTES);
    vi.advanceTimersByTime(REPORT_DELAY_MS * 0.8);
  }
  expect(app.reports.length).toBeGreaterThanOrEqual(4);
});

test('closing the reporter drops a pending report', () => {
  const app = rig([NOTES]);
  app.reporter.changed();
  app.reporter.close();
  app.settle();
  expect(app.reports).toEqual([]);
});

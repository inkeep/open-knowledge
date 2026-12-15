import { mark } from './index';

export type StartupMarks = Parameters<
  NonNullable<Window['okDesktop']>['startup']['reportMarks']
>[0];

let pageListReadyAt: number | undefined;
let activeDocSyncedAt: number | undefined;
let reported = false;
let firstContentListener: ((marks: StartupMarks) => void) | undefined;

function startupMarks(): StartupMarks | undefined {
  if (pageListReadyAt === undefined || activeDocSyncedAt === undefined) return undefined;
  return {
    pageListReadyMs: pageListReadyAt,
    firstContentMs: Math.max(pageListReadyAt, activeDocSyncedAt),
  };
}

export function onFirstContent(listener: (marks: StartupMarks) => void): void {
  const marks = reported ? startupMarks() : undefined;
  if (marks) {
    listener(marks);
    return;
  }
  firstContentListener = listener;
}

function maybeReport(): void {
  if (reported) return;
  const marks = startupMarks();
  if (!marks) return;
  reported = true;
  console.info(
    `[startup] first content ${Math.round(marks.firstContentMs - performance.timeOrigin)}ms after the page loaded (page list ${Math.round(marks.pageListReadyMs - performance.timeOrigin)}ms)`,
  );

  const reportMarks =
    typeof window !== 'undefined' ? window.okDesktop?.startup?.reportMarks : undefined;
  reportMarks?.(marks);
  firstContentListener?.(marks);
  firstContentListener = undefined;
}

export function pageListReady(): void {
  if (pageListReadyAt !== undefined) return;
  pageListReadyAt = Date.now();
  mark('ok/startup/page-list-ready');
  maybeReport();
}

export function firstContent(): void {
  if (activeDocSyncedAt !== undefined) return;
  activeDocSyncedAt = Date.now();
  mark('ok/startup/first-content');
  maybeReport();
}

export function __resetStartupMarksForTest(): void {
  pageListReadyAt = undefined;
  activeDocSyncedAt = undefined;
  reported = false;
  firstContentListener = undefined;
}

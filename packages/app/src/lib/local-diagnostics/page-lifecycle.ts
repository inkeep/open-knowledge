import { cloudWebShellBuild } from '@inkeep/openknowledge-core/launcher-shell';
import { z } from 'zod';
import { sessionItem } from '../browser-storage/web-storage';
import type {
  FindScanFacts,
  JsHeapFacts,
  LastFindFacts,
  LifecycleFacts,
  LocalDiagnosticEntry,
  NavigationKind,
} from './diagnostic-entry';
import {
  flushLocalDiagnostics,
  isLocalDiagnosticRecording,
  onLocalDiagnosticRecordingStarted,
  onLocalDiagnosticsCleared,
  recordLocalDiagnostic,
  recordPageStart,
} from './recorder';

const PAGE_SAMPLE_EVERY_MS = 30_000;
const HEARTBEAT_EVERY_MS = 5_000;

export const DIAGNOSTIC_PAGE = crypto.getRandomValues(new Uint32Array(1))[0];

export interface EditorCounts {
  readonly visual: number;
  readonly source: number;
}

// precedent #project-scope-as-one-unit app-wide: how this page counts the editors it keeps in memory, supplied by the editor cache once it loads.
let countEditors: () => EditorCounts = () => ({ visual: 0, source: 0 });

export function registerEditorCountsForDiagnostics(counter: () => EditorCounts): void {
  countEditors = counter;
}

const lastFindSchema = z.object({
  queryLength: z.number(),
  docSize: z.number(),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  matches: z.number().optional(),
});

const pageAliveSchema = z.object({
  page: z.number(),
  startedAt: z.number(),
  lastSeenAt: z.number(),
  frozenAt: z.number().optional(),
  lastJsHeapUsed: z.number().optional(),
  lastFind: lastFindSchema.optional(),
});

type PageAlive = z.infer<typeof pageAliveSchema>;

const pageAlive = sessionItem('ok-diagnostics-page-alive', {
  per: 'app',
  because: 'it is about the page in this browser tab, whichever account or brain it shows',
});

function readPageAlive(): PageAlive | null {
  const stored = pageAlive.read();
  if (stored === null) return null;
  try {
    return pageAliveSchema.parse(JSON.parse(stored));
  } catch {
    return null;
  }
}

function writePageAlive(alive: PageAlive): void {
  pageAlive.write(JSON.stringify(alive));
}

const CRASH_CONTEXT_BYTES = 4096;
const CRASH_CONTEXT_KEY = 'ok-page-health';

interface CrashReportContext {
  initialize(length: number): Promise<void>;
  set(key: string, value: string): void;
  delete(key: string): void;
}

function isCrashReportContext(value: unknown): value is CrashReportContext {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'initialize') === 'function' &&
    typeof Reflect.get(value, 'set') === 'function' &&
    typeof Reflect.get(value, 'delete') === 'function'
  );
}

// precedent #project-scope-as-one-unit app-wide: the browser accepts initialize() once per document, so every lifecycle install shares its outcome.
let crashContextReady:
  | { readonly context: CrashReportContext; readonly ready: Promise<boolean> }
  | undefined;

function readyCrashReportContext(): Promise<CrashReportContext | null> {
  const context: unknown = Reflect.get(window, 'crashReport');
  if (!isCrashReportContext(context)) return Promise.resolve(null);
  if (crashContextReady?.context !== context)
    crashContextReady = {
      context,
      ready: context.initialize(CRASH_CONTEXT_BYTES).then(
        () => true,
        (error: unknown) => {
          console.warn('[local-diagnostics] the browser refused a crash report context', error);
          return false;
        },
      ),
    };
  return crashContextReady.ready.then((ready) => (ready ? context : null));
}

// precedent #project-scope-as-one-unit app-wide: the Find this page ran last, kept in the tab marker so a page that dies mid-scan is reported with it.
let lastFind: LastFindFacts | undefined;
// precedent #project-scope-as-one-unit app-wide: writes the tab marker while this page's lifecycle is recorded.
let refreshPageAlive: () => void = () => {};

export function noteFindForDiagnostics(find: FindScanFacts): (matches: number) => void {
  if (!isLocalDiagnosticRecording()) return () => {};
  const started: LastFindFacts = { ...find, startedAt: Date.now() };
  lastFind = started;
  refreshPageAlive();
  return (matches) => {
    if (lastFind !== started) return;
    lastFind = { ...started, finishedAt: Date.now(), matches };
    refreshPageAlive();
  };
}

function jsHeap(): JsHeapFacts | undefined {
  const memory: unknown = Reflect.get(performance, 'memory');
  if (typeof memory !== 'object' || memory === null) return undefined;
  const used: unknown = Reflect.get(memory, 'usedJSHeapSize');
  const total: unknown = Reflect.get(memory, 'totalJSHeapSize');
  const limit: unknown = Reflect.get(memory, 'jsHeapSizeLimit');
  return typeof used === 'number' && typeof total === 'number' && typeof limit === 'number'
    ? { used, total, limit }
    : undefined;
}

function navigationKind(): NavigationKind {
  const entry = performance.getEntriesByType('navigation')[0];
  return entry instanceof PerformanceNavigationTiming ? entry.type : 'unknown';
}

function wasDiscarded(): { readonly wasDiscarded?: boolean } {
  const discarded: unknown = Reflect.get(document, 'wasDiscarded');
  return typeof discarded === 'boolean' ? { wasDiscarded: discarded } : {};
}

function sampleMemory(): void {
  if (!isLocalDiagnosticRecording()) return;
  const heap = jsHeap();
  const editors = countEditors();
  recordLocalDiagnostic({
    at: Date.now(),
    kind: 'memory',
    page: DIAGNOSTIC_PAGE,
    domElements: document.getElementsByTagName('*').length,
    cachedVisualEditors: editors.visual,
    cachedSourceEditors: editors.source,
    ...(heap === undefined ? {} : { jsHeap: heap }),
  });
}

function recordLifecycle(facts: LifecycleFacts): void {
  recordLocalDiagnostic({ at: Date.now(), kind: 'lifecycle', page: DIAGNOSTIC_PAGE, ...facts });
}

function startFacts(at: number): LocalDiagnosticEntry[] {
  const started: LocalDiagnosticEntry = {
    at,
    kind: 'lifecycle',
    page: DIAGNOSTIC_PAGE,
    event: 'started',
    navigation: navigationKind(),
    ...wasDiscarded(),
  };
  const previous = readPageAlive();
  if (previous === null) return [started];
  return [
    started,
    {
      at,
      kind: 'lifecycle',
      page: DIAGNOSTIC_PAGE,
      event: 'previous-page-ended-uncleanly',
      previousPage: previous.page,
      startedAt: previous.startedAt,
      lastSeenAt: previous.lastSeenAt,
      ...(previous.frozenAt === undefined ? {} : { frozenAt: previous.frozenAt }),
      ...(previous.lastJsHeapUsed === undefined ? {} : { lastJsHeapUsed: previous.lastJsHeapUsed }),
      ...(previous.lastFind === undefined ? {} : { lastFind: previous.lastFind }),
    },
  ];
}

export function recordPageLifecycle(): () => void {
  lastFind = undefined;
  const pageBuild = cloudWebShellBuild(document);
  const pageStartedAt = Date.now();
  let startedAt: number | null = recordPageStart(startFacts(pageStartedAt)) ? pageStartedAt : null;
  let left = false;
  let stopped = false;
  let frozenAt: number | undefined;
  let crashContext: CrashReportContext | null = null;
  const forgetPageAlive = () => {
    pageAlive.remove();
    crashContext?.delete(CRASH_CONTEXT_KEY);
  };
  const markAlive = () => {
    if (left || !isLocalDiagnosticRecording()) return;
    const now = Date.now();
    startedAt ??= now;
    const heapUsed = jsHeap()?.used;
    const alive: PageAlive = {
      page: DIAGNOSTIC_PAGE,
      startedAt,
      lastSeenAt: now,
      ...(frozenAt === undefined ? {} : { frozenAt }),
      ...(heapUsed === undefined ? {} : { lastJsHeapUsed: heapUsed }),
      ...(lastFind === undefined ? {} : { lastFind }),
    };
    writePageAlive(alive);
    crashContext?.set(
      CRASH_CONTEXT_KEY,
      JSON.stringify(pageBuild === null ? alive : { ...alive, build: pageBuild }),
    );
  };
  pageAlive.remove();
  markAlive();
  refreshPageAlive = markAlive;
  void readyCrashReportContext().then((context) => {
    if (stopped) return;
    crashContext = context;
    markAlive();
  });

  const heartbeat = () => {
    markAlive();
    sampleMemory();
  };
  const stopFollowingClears = onLocalDiagnosticsCleared(() => {
    lastFind = undefined;
    forgetPageAlive();
    startedAt = null;
    markAlive();
  });
  const stopFollowingStarts = onLocalDiagnosticRecordingStarted(() => {
    lastFind = undefined;
    markAlive();
  });
  const onVisibility = () => {
    const hidden = document.visibilityState === 'hidden';
    recordLifecycle({ event: hidden ? 'hidden' : 'visible' });
    if (hidden) heartbeat();
  };
  const onFreeze = () => {
    recordLifecycle({ event: 'freeze' });
    frozenAt = Date.now();
    markAlive();
    void flushLocalDiagnostics();
  };
  const onResume = () => {
    recordLifecycle({ event: 'resume' });
    frozenAt = undefined;
    markAlive();
  };
  const onPageHide = (event: PageTransitionEvent) => {
    recordLifecycle({ event: 'pagehide', persisted: event.persisted });
    left = true;
    forgetPageAlive();
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted) return;
    left = false;
    recordLifecycle({ event: 'restored' });
    markAlive();
  };

  const sampleTimer = setInterval(sampleMemory, PAGE_SAMPLE_EVERY_MS);
  const aliveTimer = setInterval(markAlive, HEARTBEAT_EVERY_MS);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('freeze', onFreeze);
  document.addEventListener('resume', onResume);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
  return () => {
    clearInterval(sampleTimer);
    clearInterval(aliveTimer);
    if (refreshPageAlive === markAlive) refreshPageAlive = () => {};
    stopFollowingClears();
    stopFollowingStarts();
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('freeze', onFreeze);
    document.removeEventListener('resume', onResume);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onPageShow);
    forgetPageAlive();
    stopped = true;
  };
}

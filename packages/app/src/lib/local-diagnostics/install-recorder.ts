import {
  DEFAULT_DIAGNOSTICS_RECORD,
  type SettingReading,
} from '@inkeep/openknowledge-core/settings';
import { registerDetailedDiagnosticsProvider } from '../detailed-diagnostics-provider';
import {
  type ConsoleLevel,
  describeConsoleCall,
  describeError,
  type LocalDiagnosticEntry,
  requestRoute,
} from './diagnostic-entry';
import { recordInteractions } from './interaction-recorder';
import { recordPageLifecycle } from './page-lifecycle';
import {
  beganBeforeLastClear,
  deleteLocalDiagnosticRecordingsForSwitchOff,
  documentNames,
  flushLocalDiagnostics,
  isLocalDiagnosticRecording,
  LOCAL_DIAGNOSTIC_BOUNDS,
  localDiagnosticRecording,
  pruneLocalDiagnosticRecordings,
  recordLocalDiagnostic,
  recordsConsole,
  setLocalDiagnosticRecording,
  startLocalDiagnosticRecordingForPage,
  withConsoleUnrecorded,
} from './recorder';

const CONSOLE_LEVELS: readonly ConsoleLevel[] = ['debug', 'log', 'info', 'warn', 'error'];
const INPUT_DURATION_THRESHOLD_MS = 16;
const RECORDED_REQUESTS: ReadonlySet<string> = new Set(['fetch', 'xmlhttprequest', 'beacon']);
const PRUNE_EVERY_MS = LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs / 6;

function epochOf(startTime: number): number {
  return Math.round(performance.timeOrigin + startTime);
}

function tenths(milliseconds: number): number {
  return Math.round(milliseconds * 10) / 10;
}

function warnOnce(message: string): (error: unknown) => void {
  let warned = false;
  return (error) => {
    if (warned) return;
    warned = true;
    console.warn(message, error);
  };
}

function recordConsole(): () => void {
  const originals = CONSOLE_LEVELS.map((level) => [level, console[level]] as const);
  const reportDescribeFailure = warnOnce(
    '[local-diagnostics] a console call could not be recorded',
  );
  for (const [level, original] of originals) {
    console[level] = (...args: unknown[]) => {
      original.apply(console, args);
      if (!recordsConsole()) return;
      try {
        recordLocalDiagnostic(describeConsoleCall(level, args, Date.now(), documentNames));
      } catch (error) {
        reportDescribeFailure(error);
      }
    };
  }
  return () => {
    for (const [level, original] of originals) console[level] = original;
  };
}

function recordErrors(): () => void {
  const onError = (event: ErrorEvent) => {
    const described = describeError(event.error ?? event.message, documentNames);
    recordLocalDiagnostic({
      at: Date.now(),
      kind: 'error',
      message: described.message,
      ...(described.stack !== undefined
        ? { stack: described.stack }
        : event.filename
          ? { stack: `${event.filename}:${event.lineno}:${event.colno}` }
          : {}),
    });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    recordLocalDiagnostic({
      at: Date.now(),
      kind: 'rejection',
      ...describeError(event.reason, documentNames),
    });
  };
  window.addEventListener('error', onError);
  window.addEventListener('unhandledrejection', onRejection);
  return () => {
    window.removeEventListener('error', onError);
    window.removeEventListener('unhandledrejection', onRejection);
  };
}

function observePerformance(
  type: string,
  init: PerformanceObserverInit,
  describe: (entry: PerformanceEntry) => LocalDiagnosticEntry | null,
): () => void {
  if (!PerformanceObserver.supportedEntryTypes.includes(type)) return () => {};
  const observer = new PerformanceObserver((list) => {
    if (!isLocalDiagnosticRecording()) return;
    for (const entry of list.getEntries()) {
      if (beganBeforeLastClear(entry.startTime)) continue;
      const described = describe(entry);
      if (described !== null) recordLocalDiagnostic(described);
    }
  });
  observer.observe({ ...init, type, buffered: true });
  return () => observer.disconnect();
}

function responseStatus(timing: PerformanceResourceTiming): number {
  const status: unknown = Reflect.get(timing, 'responseStatus');
  return typeof status === 'number' ? status : 0;
}

function recordPerformance(): Array<() => void> {
  return [
    observePerformance('longtask', {}, (entry) => ({
      at: epochOf(entry.startTime),
      kind: 'long-task',
      duration: tenths(entry.duration),
    })),
    observePerformance('event', { durationThreshold: INPUT_DURATION_THRESHOLD_MS }, (entry) => {
      const timing = entry as PerformanceEventTiming;
      return {
        at: epochOf(timing.startTime),
        kind: 'input',
        event: timing.name,
        duration: tenths(timing.duration),
        delay: tenths(timing.processingStart - timing.startTime),
        processing: tenths(timing.processingEnd - timing.processingStart),
      };
    }),
    observePerformance('resource', {}, (entry) => {
      const timing = entry as PerformanceResourceTiming;
      if (!RECORDED_REQUESTS.has(timing.initiatorType)) return null;
      return {
        at: epochOf(timing.startTime),
        kind: 'fetch',
        route: requestRoute(timing.name, window.location.origin),
        status: responseStatus(timing),
        duration: tenths(timing.duration),
      };
    }),
  ];
}

function flushWhenHidden(): () => void {
  const flushIfHidden = () => {
    if (document.visibilityState === 'hidden') void flushLocalDiagnostics();
  };
  const flush = () => void flushLocalDiagnostics();
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', flushIfHidden);
  return () => {
    window.removeEventListener('pagehide', flush);
    document.removeEventListener('visibilitychange', flushIfHidden);
  };
}

function warnUncleared(error: unknown): void {
  console.warn('[local-diagnostics] the on-device recording could not be deleted', error);
}

export type FollowRecording = (
  name: 'diagnostics.record',
  apply: (entry: SettingReading<boolean> | undefined) => void,
) => () => void;

function followSwitch(follow: FollowRecording): () => void {
  let unregister: (() => void) | null = null;
  const stop = follow('diagnostics.record', (entry) => {
    const enabled = entry?.value ?? DEFAULT_DIAGNOSTICS_RECORD;
    setLocalDiagnosticRecording(enabled);
    if (enabled) unregister ??= registerDetailedDiagnosticsProvider(localDiagnosticRecording);
    else {
      unregister?.();
      unregister = null;
      if (entry?.value === false)
        deleteLocalDiagnosticRecordingsForSwitchOff(entry).catch(warnUncleared);
    }
  });
  return () => {
    stop();
    unregister?.();
    unregister = null;
    setLocalDiagnosticRecording(null);
  };
}

function pruneExpired(): () => void {
  const reported = new Set<string>();
  const reportPruneFailure = warnOnce(
    '[local-diagnostics] the on-device recordings could not be listed for pruning',
  );
  const prune = () => {
    pruneLocalDiagnosticRecordings().then((failures) => {
      for (const { name, error } of failures) {
        if (reported.has(name)) continue;
        reported.add(name);
        withConsoleUnrecorded(() =>
          console.warn(
            `[local-diagnostics] expired entries could not be removed from the on-device recording ${name}`,
            error,
          ),
        );
      }
    }, reportPruneFailure);
  };
  prune();
  const timer = setInterval(prune, PRUNE_EVERY_MS);
  return () => clearInterval(timer);
}

export function installLocalDiagnosticRecorder(follow: FollowRecording): () => void {
  startLocalDiagnosticRecordingForPage();
  const stops = [
    followSwitch(follow),
    pruneExpired(),
    recordConsole(),
    recordErrors(),
    ...recordPerformance(),
    recordPageLifecycle(),
    flushWhenHidden(),
    recordInteractions(),
  ];
  return () => {
    for (const stop of stops.reverse()) stop();
  };
}

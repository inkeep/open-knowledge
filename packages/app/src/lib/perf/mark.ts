import { emitDiagnosticBreadcrumb } from '../diagnostic-breadcrumb';
import { recordDiagnosticMark, withConsoleUnrecorded } from '../local-diagnostics/recorder';
import { recordCounter, recordHistogram, recordMark } from './collector';
import type { DevToolsTrackEntry, PerfMarkDetail } from './types';

const NAME_RE = /^ok\/[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;

export const BUNDLED_TRACKS: ReadonlySet<string> = new Set([
  'ok/caret-reveal',
  'ok/scroll-restore',
]);

export function validatePerfMarkName(name: string): boolean {
  return NAME_RE.test(name);
}

function deriveTrack(name: string): string {
  const parts = name.split('/');
  if (parts.length < 2) return 'ok';
  return `${parts[0]}/${parts[1]}`;
}

function propsToDevToolsTuples(
  props: Record<string, unknown> | undefined,
): Array<[string, string]> | undefined {
  if (!props) return undefined;
  const entries = Object.entries(props);
  if (entries.length === 0) return undefined;
  return entries.map(([k, v]) => {
    if (v === null || v === undefined) return [k, String(v)];
    if (typeof v === 'string') return [k, v];
    if (typeof v === 'number' || typeof v === 'boolean') return [k, String(v)];
    try {
      return [k, JSON.stringify(v)];
    } catch {
      return [k, '[unserializable]'];
    }
  });
}

interface MarkOptions {
  startTime?: number;
  duration?: number;
  tooltipText?: string;
}

export interface MarkFn {
  (name: string, props?: Record<string, unknown>, opts?: MarkOptions): void;
  count(name: string, props?: Record<string, string | number | boolean>): void;
  histogram(
    name: string,
    props: Record<string, string | number | boolean>,
    durationMs: number,
  ): void;
}

export const MEASURES_KEPT_PER_NAME = 5000;

// precedent #project-scope-as-one-unit app-wide: counts the page's User Timing measures per name, and that buffer outlives a project switch
const measuresAddedSinceCheck = new Map<string, number>();

function makeRoomForMeasure(name: string): void {
  const added = (measuresAddedSinceCheck.get(name) ?? 0) + 1;
  if (added <= MEASURES_KEPT_PER_NAME) {
    measuresAddedSinceCheck.set(name, added);
    return;
  }
  const buffered = performance.getEntriesByName(name, 'measure').length;
  if (buffered < MEASURES_KEPT_PER_NAME) {
    measuresAddedSinceCheck.set(name, buffered + 1);
    return;
  }
  performance.clearMeasures(name);
  measuresAddedSinceCheck.set(name, 1);
}

function markImpl(name: string, props?: Record<string, unknown>, opts?: MarkOptions): void {
  if (!import.meta.env?.PROD && !validatePerfMarkName(name)) {
    console.warn(`[perf] mark name "${name}" does not match ok/<subsystem>/<event>`);
  }

  const track = deriveTrack(name);
  if (BUNDLED_TRACKS.has(track)) withConsoleUnrecorded(() => emitDiagnosticBreadcrumb(name, props));

  if (typeof performance === 'undefined' || !performance.measure) return;

  const properties = propsToDevToolsTuples(props);
  const devtools: DevToolsTrackEntry = {
    dataType: 'track-entry',
    track,
    ...(properties ? { properties } : {}),
    ...(opts?.tooltipText ? { tooltipText: opts.tooltipText } : {}),
  };
  const detail: PerfMarkDetail = { devtools };

  const now = performance.now();
  const start = opts?.startTime ?? now;
  const duration = opts?.duration ?? Math.max(0, now - start);
  recordDiagnosticMark(name, duration, props);

  try {
    makeRoomForMeasure(name);
    performance.measure(name, {
      start,
      duration,
      detail,
    });
  } catch {}

  recordMark({
    name,
    startTime: start,
    duration,
    track,
    ...(props ? { properties: props } : {}),
  });
}

function countImpl(name: string, props?: Record<string, string | number | boolean>): void {
  if (!import.meta.env?.PROD && !validatePerfMarkName(name)) {
    console.warn(`[perf] mark.count name "${name}" does not match ok/<subsystem>/<event>`);
  }
  recordCounter(name, props);
  recordDiagnosticMark(name, 0, props);
}

function histogramImpl(
  name: string,
  props: Record<string, string | number | boolean>,
  durationMs: number,
): void {
  if (!import.meta.env?.PROD && !validatePerfMarkName(name)) {
    console.warn(`[perf] mark.histogram name "${name}" does not match ok/<subsystem>/<event>`);
  }
  markImpl(name, { ...props, durationMs }, { duration: durationMs });
  recordHistogram(name, durationMs);
}

export const mark: MarkFn = Object.assign(markImpl, {
  count: countImpl,
  histogram: histogramImpl,
});

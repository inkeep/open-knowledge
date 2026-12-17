import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetCardinalityWarnings, getCollector, getHistogramSnapshot } from './collector';
import { MEASURES_KEPT_PER_NAME, mark, validatePerfMarkName } from './mark';

describe('validatePerfMarkName', () => {
  test('accepts canonical ok/<subsystem>/<event>', () => {
    expect(validatePerfMarkName('ok/sync/resolve')).toBe(true);
    expect(validatePerfMarkName('ok/nav/hash-change')).toBe(true);
    expect(validatePerfMarkName('ok/activity/mode-flip')).toBe(true);
    expect(validatePerfMarkName('ok/render/app')).toBe(true);
    expect(validatePerfMarkName('ok/vitals/inp')).toBe(true);
  });

  test('rejects missing ok/ prefix', () => {
    expect(validatePerfMarkName('sync/resolve')).toBe(false);
  });

  test('rejects missing event segment', () => {
    expect(validatePerfMarkName('ok/sync')).toBe(false);
  });

  test('rejects uppercase or snake_case', () => {
    expect(validatePerfMarkName('ok/Sync/resolve')).toBe(false);
    expect(validatePerfMarkName('ok/sync/RESOLVE')).toBe(false);
    expect(validatePerfMarkName('ok/sync/snake_case')).toBe(false);
  });
});

describe('mark', () => {
  beforeEach(() => {
    getCollector()?.reset();
  });

  afterEach(() => {
    try {
      performance.clearMeasures();
    } catch {}
  });

  test('creates a performance entry with the given name', () => {
    mark('ok/test/emit-one');
    const entries = performance.getEntriesByName('ok/test/emit-one');
    expect(entries.length).toBeGreaterThanOrEqual(1);
    expect(entries[0].entryType).toBe('measure');
  });

  test('performance entry carries devtools track-entry detail', () => {
    mark('ok/sync/resolve', { documentPath: 'README', elapsedMs: 42 });
    const entries = performance.getEntriesByName('ok/sync/resolve') as PerformanceMeasure[];
    const last = entries[entries.length - 1];
    const detail = last.detail as {
      devtools: {
        dataType: string;
        track: string;
        properties?: Array<[string, string]>;
      };
    };
    expect(detail.devtools.dataType).toBe('track-entry');
    expect(detail.devtools.track).toBe('ok/sync');
    const props = detail.devtools.properties ?? [];
    const asMap = Object.fromEntries(props);
    expect(asMap.documentPath).toBe('README');
    expect(asMap.elapsedMs).toBe('42');
  });

  test('in dev mode, collector.marks receives the event', () => {
    mark('ok/test/collector-push', { a: 1 });
    const c = getCollector();
    expect(c).toBeDefined();
    const found = c?.marks.toArray().find((m) => m.name === 'ok/test/collector-push');
    expect(found).toBeDefined();
    expect(found?.track).toBe('ok/test');
    expect(found?.properties).toEqual({ a: 1 });
  });

  test('properties serialize nested objects as JSON', () => {
    mark('ok/test/nested-props', { info: { key: 'value', n: 3 } });
    const last = performance.getEntriesByName('ok/test/nested-props')[0] as PerformanceMeasure;
    const detail = last.detail as {
      devtools: { properties?: Array<[string, string]> };
    };
    const asMap = Object.fromEntries(detail.devtools.properties ?? []);
    expect(asMap.info).toBe('{"key":"value","n":3}');
  });

  test('duration defaults to zero for point events', () => {
    mark('ok/test/point-event');
    const entry = performance.getEntriesByName('ok/test/point-event')[0] as PerformanceMeasure;
    expect(entry.duration).toBe(0);
  });
});

describe('mark.count', () => {
  beforeEach(() => {
    getCollector()?.reset();
    __resetCardinalityWarnings();
  });

  test('increments the counter total on each call', () => {
    mark.count('ok/test/cnt');
    mark.count('ok/test/cnt');
    mark.count('ok/test/cnt');
    const c = getCollector();
    expect(c?.counters['ok/test/cnt']?.total).toBe(3);
  });

  test('increments per-prop subcounters by stringified value', () => {
    mark.count('ok/pool/open', { hit: true });
    mark.count('ok/pool/open', { hit: true });
    mark.count('ok/pool/open', { hit: false });
    const c = getCollector();
    const counter = c?.counters['ok/pool/open'];
    expect(counter?.total).toBe(3);
    expect(counter?.byProp.hit).toEqual({ true: 2, false: 1 });
  });

  test('counters are independent by name', () => {
    mark.count('ok/a/x');
    mark.count('ok/b/y');
    mark.count('ok/a/x');
    const c = getCollector();
    expect(c?.counters['ok/a/x']?.total).toBe(2);
    expect(c?.counters['ok/b/y']?.total).toBe(1);
  });

  test('warns once when prop key cardinality exceeds 100 distinct values', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (let i = 0; i < 100; i += 1) {
        mark.count('ok/test/card', { docId: `d-${i}` });
      }
      const startCalls = warnSpy.mock.calls.length;
      mark.count('ok/test/card', { docId: 'd-101' });
      mark.count('ok/test/card', { docId: 'd-102' });
      mark.count('ok/test/card', { docId: 'd-103' });
      const warns = warnSpy.mock.calls
        .slice(startCalls)
        .filter((args) => String(args[0]).includes('cardinality footgun'));
      expect(warns.length).toBe(1);
      expect(String(warns[0]?.[0])).toContain('ok/test/card');
      expect(String(warns[0]?.[0])).toContain('docId');
      expect(getCollector()?.counters['ok/test/card']?.total).toBe(103);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('warns in dev when name fails the regex', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mark.count('Bad/Name/Here');
      const found = warnSpy.mock.calls.some((args) => String(args[0]).includes('mark.count name'));
      expect(found).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('mark.histogram', () => {
  beforeEach(() => {
    getCollector()?.reset();
  });

  test('records a sample and emits a paired DevTools mark', () => {
    mark.histogram('ok/test/dur', { mode: 'WYSIWYG' }, 25);
    const snap = getHistogramSnapshot('ok/test/dur');
    expect(snap?.count).toBe(1);
    expect(snap?.min).toBe(25);
    expect(snap?.max).toBe(25);

    const entries = performance.getEntriesByName('ok/test/dur');
    expect(entries.length).toBeGreaterThanOrEqual(1);
    const last = entries[entries.length - 1] as PerformanceMeasure;
    const detail = last.detail as { devtools: { properties?: Array<[string, string]> } };
    const asMap = Object.fromEntries(detail.devtools.properties ?? []);
    expect(asMap.durationMs).toBe('25');
    expect(asMap.mode).toBe('WYSIWYG');
  });

  test('histograms are independent by name', () => {
    for (let i = 0; i < 5; i += 1) mark.histogram('ok/test/a', {}, 10);
    for (let i = 0; i < 3; i += 1) mark.histogram('ok/test/b', {}, 50);
    expect(getHistogramSnapshot('ok/test/a')?.count).toBe(5);
    expect(getHistogramSnapshot('ok/test/b')?.count).toBe(3);
    expect(getHistogramSnapshot('ok/test/a')?.p50).toBe(10);
    expect(getHistogramSnapshot('ok/test/b')?.p50).toBe(50);
  });

  test('warns in dev when name fails the regex', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      mark.histogram('Bad/Name', {}, 1);
      const found = warnSpy.mock.calls.some((args) =>
        String(args[0]).includes('mark.histogram name'),
      );
      expect(found).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('mark measure buffer', () => {
  const SESSION_MARKS = 25_000;
  const SESSION_RETENTION_BUDGET = SESSION_MARKS / 5;

  afterEach(() => {
    performance.clearMeasures();
    getCollector()?.reset();
  });

  function seqOf(entry: PerformanceEntry | undefined): string | undefined {
    const detail = (entry as PerformanceMeasure | undefined)?.detail as
      | { devtools: { properties?: Array<[string, string]> } }
      | undefined;
    return Object.fromEntries(detail?.devtools.properties ?? []).seq;
  }

  test('a long session of marks under one name keeps a bounded buffer with the newest mark readable', () => {
    const name = 'ok/test/long-session';
    let peak = 0;
    for (let seq = 0; seq < SESSION_MARKS; seq += 1) {
      mark(name, { seq });
      peak = Math.max(peak, performance.getEntriesByName(name, 'measure').length);
    }

    expect(peak).toBeLessThanOrEqual(SESSION_RETENTION_BUDGET);
    expect(peak).toBeLessThanOrEqual(MEASURES_KEPT_PER_NAME);
    const entries = performance.getEntriesByName(name, 'measure');
    expect(seqOf(entries.at(-1))).toBe(String(SESSION_MARKS - 1));
  });

  test('a mark under another name stays readable while one name runs a long session', () => {
    mark('ok/test/emitted-once');
    for (let seq = 0; seq < SESSION_MARKS; seq += 1) mark('ok/test/busy-name', { seq });

    expect(performance.getEntriesByName('ok/test/emitted-once', 'measure')).toHaveLength(1);
  });

  test('a reader that clears a name and then counts its own marks sees every one of them', () => {
    const name = 'ok/test/cleared-by-reader';
    const half = MEASURES_KEPT_PER_NAME / 2;
    for (let seq = 0; seq < SESSION_MARKS + half; seq += 1) mark(name, { seq });

    performance.clearMeasures(name);
    const counted = MEASURES_KEPT_PER_NAME - 1;
    for (let seq = 0; seq < counted; seq += 1) mark(name, { seq });

    expect(performance.getEntriesByName(name, 'measure')).toHaveLength(counted);
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  buildCalibrationReport,
  classifyContentBytes,
  computeMedianRotationDistance,
  computeSizeDistributionPct,
  loadTraces,
} from './calibrate.ts';
import { tightFixture } from './tight.ts';
import { SIZE_ENVELOPES } from './types.ts';

describe('classifyContentBytes', () => {
  test('places envelope boundaries in the expected class', () => {
    expect(classifyContentBytes(SIZE_ENVELOPES.small.minBytes)).toBe('small');
    expect(classifyContentBytes(SIZE_ENVELOPES.small.maxBytes - 1)).toBe('small');
    expect(classifyContentBytes(SIZE_ENVELOPES.medium.minBytes)).toBe('medium');
    expect(classifyContentBytes(SIZE_ENVELOPES.medium.maxBytes - 1)).toBe('medium');
    expect(classifyContentBytes(SIZE_ENVELOPES.large.minBytes)).toBe('large');
    expect(classifyContentBytes(SIZE_ENVELOPES.large.maxBytes - 1)).toBe('large');
  });

  test('clamps oversized docs to large', () => {
    expect(classifyContentBytes(SIZE_ENVELOPES.large.maxBytes * 10)).toBe('large');
  });
});

describe('computeSizeDistributionPct', () => {
  test('empty input returns zeros (no NaN)', () => {
    const dist = computeSizeDistributionPct([]);
    expect(dist).toEqual({ small: 0, medium: 0, large: 0 });
  });

  test('uniform input produces uniform percentage', () => {
    const dist = computeSizeDistributionPct(['small', 'medium', 'large', 'small']);
    expect(dist.small).toBe(50);
    expect(dist.medium).toBe(25);
    expect(dist.large).toBe(25);
  });
});

describe('computeMedianRotationDistance', () => {
  test('returns null when no repeat visits are observed', () => {
    const events = [
      { documentPath: 'a', contentBytes: 1000, openedAt: 1 },
      { documentPath: 'b', contentBytes: 1000, openedAt: 2 },
      { documentPath: 'c', contentBytes: 1000, openedAt: 3 },
    ];
    expect(computeMedianRotationDistance(events)).toBeNull();
  });

  test('measures distinct docs between repeat visits', () => {
    const events = [
      { documentPath: 'a', contentBytes: 1000, openedAt: 1 },
      { documentPath: 'b', contentBytes: 1000, openedAt: 2 },
      { documentPath: 'c', contentBytes: 1000, openedAt: 3 },
      { documentPath: 'a', contentBytes: 1000, openedAt: 4 },
    ];
    expect(computeMedianRotationDistance(events)).toBe(2);
  });

  test('median of multiple repeat distances', () => {
    const events = [
      { documentPath: 'a', contentBytes: 1000, openedAt: 1 },
      { documentPath: 'b', contentBytes: 1000, openedAt: 2 },
      { documentPath: 'c', contentBytes: 1000, openedAt: 3 },
      { documentPath: 'a', contentBytes: 1000, openedAt: 4 },
      { documentPath: 'b', contentBytes: 1000, openedAt: 5 },
      { documentPath: 'c', contentBytes: 1000, openedAt: 6 },
    ];
    expect(computeMedianRotationDistance(events)).toBe(2);
  });
});

describe('loadTraces', () => {
  test('missing trace dir returns []', () => {
    const empty = loadTraces('/this/path/should/not/exist/at/all');
    expect(empty).toEqual([]);
  });

  test('reads JSONL files and sorts by openedAt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-regime-rotation-calibrate-'));
    try {
      writeFileSync(
        join(dir, 'sample.jsonl'),
        [
          JSON.stringify({ documentPath: 'late', contentBytes: 1000, openedAt: 100 }),
          JSON.stringify({ documentPath: 'early', contentBytes: 1000, openedAt: 1 }),
          '',
          JSON.stringify({ documentPath: 'middle', contentBytes: 1000, openedAt: 50 }),
        ].join('\n'),
      );
      const events = loadTraces(dir);
      expect(events.map((e) => e.documentPath)).toEqual(['early', 'middle', 'late']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('skips entries with missing required fields silently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-regime-rotation-calibrate-bad-'));
    try {
      writeFileSync(
        join(dir, 'bad.jsonl'),
        [
          JSON.stringify({ documentPath: 'ok', contentBytes: 500, openedAt: 1 }),
          JSON.stringify({ documentPath: 'missing-bytes', openedAt: 2 }),
          JSON.stringify({ contentBytes: 999, openedAt: 3 }),
        ].join('\n'),
      );
      const events = loadTraces(dir);
      expect(events.length).toBe(1);
      expect(events[0]?.documentPath).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('skips truly malformed (unparseable) JSONL lines silently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cache-regime-rotation-calibrate-truncated-'));
    try {
      writeFileSync(
        join(dir, 'truncated.jsonl'),
        [
          JSON.stringify({ documentPath: 'first', contentBytes: 500, openedAt: 1 }),
          '{"documentPath":"second","contentBytes":600,"opene',
          JSON.stringify({ documentPath: 'third', contentBytes: 700, openedAt: 3 }),
          '{broken json[',
          'totally not json',
        ].join('\n'),
      );
      const events = loadTraces(dir);
      expect(events.length).toBe(2);
      expect(events.map((e) => e.documentPath).sort()).toEqual(['first', 'third']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildCalibrationReport', () => {
  test('aggregates events into per-fixture drift lines without mutating inputs', () => {
    const events = [
      { documentPath: 'a', contentBytes: 1000, openedAt: 1 },
      { documentPath: 'b', contentBytes: 20_000, openedAt: 2 },
      { documentPath: 'c', contentBytes: 200_000, openedAt: 3 },
      { documentPath: 'a', contentBytes: 1000, openedAt: 4 },
    ];
    const report = buildCalibrationReport(events, [tightFixture], '/dev/null');
    expect(report.traceDir).toBe('/dev/null');
    expect(report.traceTotalEvents).toBe(4);
    expect(report.traceDistinctDocs).toBe(3);
    expect(report.fixtures).toHaveLength(1);
    expect(report.fixtures[0]?.ref).toBe('tight');
    expect(report.fixtures[0]?.lines.length).toBeGreaterThan(0);
    for (const line of report.fixtures[0]?.lines ?? []) {
      expect(['OK', 'DRIFT']).toContain(line.drift);
    }
  });

  test('handles a trace with no repeats — distance line stays OK (drift unknown)', () => {
    const events = [
      { documentPath: 'a', contentBytes: 1000, openedAt: 1 },
      { documentPath: 'b', contentBytes: 20_000, openedAt: 2 },
    ];
    const report = buildCalibrationReport(events, [tightFixture], '/dev/null');
    const distanceLine = report.fixtures[0]?.lines.find((l) => l.label === 'rotation distance');
    expect(distanceLine?.drift).toBe('OK');
    expect(distanceLine?.trace).toBe('(no repeats)');
  });
});

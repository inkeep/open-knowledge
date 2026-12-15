import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExportResult } from '@opentelemetry/core';
import { ExportResultCode } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  FileSpanExporter,
  logAppenderOptions,
  logsCurrentPath,
  PinoFileSink,
  RotatingAppender,
  spansCurrentPath,
} from './telemetry-file-sink.ts';

const seam = vi.hoisted(() => ({
  root: undefined as string | undefined,
  writes: [] as Array<{ path: string; bytes: number; sizeAfter: number }>,
  holds: [] as Array<{ onReached: () => void; outcome: Promise<Error | undefined> }>,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fsp = await importOriginal<typeof import('node:fs/promises')>();
  const { statSync } = await import('node:fs');
  const writeFile = (async (...args: Parameters<typeof fsp.writeFile>) => {
    const [file, data] = args;
    if (seam.root === undefined || typeof file !== 'string' || !file.startsWith(seam.root)) {
      return fsp.writeFile(...args);
    }
    const hold = seam.holds.shift();
    if (hold !== undefined) {
      hold.onReached();
      const failure = await hold.outcome;
      if (failure !== undefined) throw failure;
    }
    await fsp.writeFile(...args);
    seam.writes.push({
      path: file,
      bytes:
        typeof data === 'string'
          ? Buffer.byteLength(data)
          : ArrayBuffer.isView(data)
            ? data.byteLength
            : Number.NaN,
      sizeAfter: statSync(file).size,
    });
  }) as typeof fsp.writeFile;
  return { ...fsp, default: { ...fsp, writeFile }, writeFile };
});

interface HeldWrite {
  readonly reached: Promise<void>;
  release(failure?: Error): void;
}

const heldWrites: HeldWrite[] = [];

function holdNextWrite(): HeldWrite {
  const reached = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<Error | undefined>();
  seam.holds.push({ onReached: () => reached.resolve(), outcome: outcome.promise });
  const held: HeldWrite = {
    reached: reached.promise,
    release: (failure) => outcome.resolve(failure),
  };
  heldWrites.push(held);
  return held;
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'ok-appender-batching-test-'));
  seam.root = tmp;
  seam.writes = [];
});
afterEach(() => {
  seam.holds = [];
  for (const held of heldWrites.splice(0)) held.release(new Error('test ended'));
  seam.root = undefined;
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

function settledOutcomes(results: PromiseSettledResult<void>[]): string[] {
  return results.map((result) =>
    result.status === 'fulfilled'
      ? 'written'
      : result.reason instanceof Error
        ? result.reason.message
        : String(result.reason),
  );
}

describe('RotatingAppender group commit', () => {
  test('appends that arrive while a write is in flight land in one write, in order, from every appender on the path', async () => {
    const currentPath = join(tmp, 'logs', 'current.jsonl');
    const previousPath = join(tmp, 'logs', 'prev.jsonl');
    const maxBytes = 25 * 1024 * 1024;
    const first = new RotatingAppender({ currentPath, previousPath, maxBytes });
    const second = new RotatingAppender({ currentPath, previousPath, maxBytes });

    const inFlight = holdNextWrite();
    const leading = first.append('line-0\n');
    await inFlight.reached;
    const queuedLines = Array.from({ length: 200 }, (_, index) => `line-${index + 1}\n`);
    const queued = queuedLines.map((line, index) =>
      (index % 2 === 0 ? second : first).append(line),
    );
    inFlight.release();

    const results = await Promise.allSettled([leading, ...queued]);

    expect(settledOutcomes(results)).toEqual(Array.from({ length: 201 }, () => 'written'));
    expect(readFileSync(currentPath, 'utf-8')).toBe(['line-0\n', ...queuedLines].join(''));
    expect(seam.writes.map((write) => write.bytes)).toEqual([
      Buffer.byteLength('line-0\n'),
      Buffer.byteLength(queuedLines.join('')),
    ]);
  });

  test('a failed write rejects every append in its batch, and the batch queued behind it still writes', async () => {
    const currentPath = join(tmp, 'fail', 'current.jsonl');
    const appender = new RotatingAppender({
      currentPath,
      previousPath: join(tmp, 'fail', 'prev.jsonl'),
      maxBytes: 25 * 1024 * 1024,
    });

    const inFlight = holdNextWrite();
    const leading = appender.append('a\n');
    await inFlight.reached;
    const failing = holdNextWrite();
    const doomed = ['b1\n', 'b2\n', 'b3\n'].map((line) => appender.append(line));
    inFlight.release();
    await failing.reached;
    const later = ['c1\n', 'c2\n'].map((line) => appender.append(line));
    failing.release(new Error('injected write failure'));

    const results = await Promise.allSettled([leading, ...doomed, ...later]);

    expect(settledOutcomes(results)).toEqual([
      'written',
      'injected write failure',
      'injected write failure',
      'injected write failure',
      'written',
      'written',
    ]);
    expect(readFileSync(currentPath, 'utf-8')).toBe('a\nc1\nc2\n');
  });

  test('a burst crossing maxBytes rotates once and overshoots by at most the batch cap plus one chunk', async () => {
    const currentPath = join(tmp, 'rotate', 'current.jsonl');
    const previousPath = join(tmp, 'rotate', 'prev.jsonl');
    const maxBytes = 4096;
    const batchCap = maxBytes / 16;
    const appender = new RotatingAppender({ currentPath, previousPath, maxBytes });

    const smallLine = (index: number) => `${String(index).padStart(4, '0')}${'s'.repeat(45)}\n`;
    const bigLine = `${'B'.repeat(999)}\n`;
    const burst = [
      ...Array.from({ length: 60 }, (_, index) => smallLine(index + 1)),
      bigLine,
      ...Array.from({ length: 60 }, (_, index) => smallLine(index + 61)),
    ];
    const largestChunk = Math.max(...burst.map((line) => Buffer.byteLength(line)));

    const inFlight = holdNextWrite();
    const leading = appender.append(smallLine(0));
    await inFlight.reached;
    const queued = burst.map((line) => appender.append(line));
    inFlight.release();
    const results = await Promise.allSettled([leading, ...queued]);

    expect(settledOutcomes(results).filter((outcome) => outcome !== 'written')).toEqual([]);
    expect(seam.writes.length).toBeLessThan(burst.length + 1);
    expect(Math.max(...seam.writes.map((write) => write.sizeAfter))).toBeLessThanOrEqual(
      maxBytes + batchCap + largestChunk,
    );
    expect(existsSync(previousPath)).toBe(true);
    expect(readFileSync(previousPath, 'utf-8') + readFileSync(currentPath, 'utf-8')).toBe(
      [smallLine(0), ...burst].join(''),
    );
    expect(seam.writes.some((write) => write.bytes === Buffer.byteLength(bigLine))).toBe(true);
  });
});

interface SpanLine {
  resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ name: string }> }> }>;
}

function spanNames(line: string): string[] {
  const envelope = JSON.parse(line) as SpanLine;
  return envelope.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans.map((span) => span.name)),
  );
}

describe('FileSpanExporter batching', () => {
  test('span exports queued behind a write in flight share one write, and each stays its own complete line, in order', async () => {
    const collected = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(collected)],
    });
    const tracer = provider.getTracer('batching-test');
    for (const name of ['export-0', 'export-1', 'export-2']) tracer.startSpan(name).end();
    const [leadingSpan, ...queuedSpans] = collected.getFinishedSpans();
    if (leadingSpan === undefined) throw new Error('expected finished spans');
    expect(queuedSpans).toHaveLength(2);
    const exporter = new FileSpanExporter({
      projectDir: tmp,
      home: join(tmp, 'home'),
      maxBytes: 50 * 1024 * 1024,
    });
    const exportSpan = (span: ReadableSpan) =>
      new Promise<ExportResult>((resolve) => exporter.export([span], resolve));

    const inFlight = holdNextWrite();
    const leading = exportSpan(leadingSpan);
    await inFlight.reached;
    const queued = queuedSpans.map(exportSpan);
    inFlight.release();
    const results = await Promise.all([leading, ...queued]);

    expect(results.map((result) => result.code)).toEqual([
      ExportResultCode.SUCCESS,
      ExportResultCode.SUCCESS,
      ExportResultCode.SUCCESS,
    ]);
    const lines = readFileSync(spansCurrentPath(tmp, join(tmp, 'home')), 'utf-8').split('\n');
    expect(lines.pop()).toBe('');
    expect(lines.map(spanNames)).toEqual([['export-0'], ['export-1'], ['export-2']]);
    const lineBytes = lines.map((line) => Buffer.byteLength(line) + 1);
    expect(seam.writes.map((write) => write.bytes)).toEqual([
      lineBytes[0],
      (lineBytes[1] ?? 0) + (lineBytes[2] ?? 0),
    ]);
    await provider.shutdown();
  });
});

describe('PinoFileSink batching', () => {
  test('a burst of log lines reaches the file in order in far fewer writes, and drain waits for all of them', async () => {
    const sink = new PinoFileSink(
      logAppenderOptions({
        projectDir: tmp,
        home: join(tmp, 'home'),
        maxBytes: 25 * 1024 * 1024,
      }),
    );
    const lines = Array.from(
      { length: 2000 },
      (_, index) => `${JSON.stringify({ level: 30, seq: index, msg: 'x'.repeat(200) })}\n`,
    );
    const burstBytes = Buffer.byteLength(lines.join(''));

    for (const line of lines) sink.write(line);
    await sink.drain();

    expect(readFileSync(logsCurrentPath(tmp, join(tmp, 'home')), 'utf-8')).toBe(lines.join(''));
    expect(seam.writes.length).toBeLessThanOrEqual(Math.ceil(burstBytes / (256 * 1024)) + 2);
  });

  test('a burst whose writes all fail surfaces no error to pino and reports every dropped line', async () => {
    mkdirSync(logsCurrentPath(tmp, join(tmp, 'home')), { recursive: true });
    const reports: Array<{ event: string; error: string; suppressed: number }> = [];
    vi.spyOn(console, 'error').mockImplementation((arg: unknown) => {
      reports.push(JSON.parse(String(arg)));
    });
    const sink = new PinoFileSink(
      logAppenderOptions({
        projectDir: tmp,
        home: join(tmp, 'home'),
        maxBytes: 25 * 1024 * 1024,
      }),
    );
    const streamErrors: unknown[] = [];
    sink.on('error', (err) => streamErrors.push(err));
    const lines = Array.from({ length: 50 }, (_, index) => `{"seq":${index}}\n`);

    const callbackErrors = await Promise.all(
      lines.map(
        (line) =>
          new Promise<unknown>((resolve) => {
            sink.write(line, (err) => resolve(err ?? null));
          }),
      ),
    );
    await sink.drain();

    expect({
      callbackErrors: callbackErrors.filter((err) => err !== null),
      streamErrors,
    }).toEqual({ callbackErrors: [], streamErrors: [] });
    const dropped = reports.filter((report) => report.event === 'pino-file-sink-write-dropped');
    const reportedDrops = dropped.reduce(
      (total, report) => total + report.suppressed + (report.error === 'flushed at drain' ? 0 : 1),
      0,
    );
    expect(dropped.length).toBeGreaterThan(0);
    expect(reportedDrops).toBe(lines.length);
  });
});

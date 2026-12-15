import { AsyncResource } from 'node:async_hooks';
import { statSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core/brain-discovery';
import { okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import type { Context } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import { ExportResultCode } from '@opentelemetry/core';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import type {
  ReadableSpan,
  Span,
  SpanExporter,
  SpanProcessor,
} from '@opentelemetry/sdk-trace-base';

const pinoFileSinkContext = new AsyncResource('PinoFileSink');

export interface RotatingAppenderOpts {
  currentPath: string;
  previousPath: string;
  maxBytes: number;
}

type AppendChunk = string | Uint8Array;

interface AppendBatch {
  readonly chunks: AppendChunk[];
  byteLength: number;
  readonly byteCap: number;
  readonly written: Promise<void>;
}

interface PathWriteState {
  tail: Promise<void>;
  open: AppendBatch | undefined;
  parentDirEnsured: boolean;
}

const pathWriteState = new Map<string, PathWriteState>();

function getPathWriteState(currentPath: string): PathWriteState {
  let state = pathWriteState.get(currentPath);
  if (!state) {
    state = { tail: Promise.resolve(), open: undefined, parentDirEnsured: false };
    pathWriteState.set(currentPath, state);
  }
  return state;
}

const MAX_BATCH_BYTES = 256 * 1024;
const MAX_BATCH_SHARE_OF_FILE = 1 / 16;

function batchByteCap(maxBytes: number): number {
  return Math.min(MAX_BATCH_BYTES, Math.max(1, Math.floor(maxBytes * MAX_BATCH_SHARE_OF_FILE)));
}

function chunkByteLength(chunk: AppendChunk): number {
  return typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength;
}

function joinChunks(chunks: readonly AppendChunk[]): AppendChunk {
  if (chunks.every((chunk) => typeof chunk === 'string')) return chunks.join('');
  return Buffer.concat(
    chunks.map((chunk) => (typeof chunk === 'string' ? Buffer.from(chunk) : chunk)),
  );
}

export class RotatingAppender {
  readonly #currentPath: string;
  readonly #previousPath: string;
  readonly #maxBytes: number;
  readonly #byteCap: number;
  readonly #state: PathWriteState;

  constructor(opts: RotatingAppenderOpts) {
    this.#currentPath = opts.currentPath;
    this.#previousPath = opts.previousPath;
    this.#maxBytes = opts.maxBytes;
    this.#byteCap = batchByteCap(opts.maxBytes);
    this.#state = getPathWriteState(opts.currentPath);
  }

  append(data: AppendChunk): Promise<void> {
    const byteLength = chunkByteLength(data);
    const open = this.#state.open;
    if (open !== undefined && open.byteLength + byteLength <= open.byteCap) {
      open.chunks.push(data);
      open.byteLength += byteLength;
      return open.written;
    }
    const state = this.#state;
    const batch: AppendBatch = {
      chunks: [data],
      byteLength,
      byteCap: this.#byteCap,
      written: state.tail.catch(() => undefined).then(() => this.#writeBatch(batch)),
    };
    state.open = batch;
    state.tail = batch.written;
    return batch.written;
  }

  static async drainPath(currentPath: string): Promise<void> {
    await pathWriteState.get(currentPath)?.tail.catch(() => undefined);
  }

  drain(): Promise<void> {
    return RotatingAppender.drainPath(this.#currentPath);
  }

  async #writeBatch(batch: AppendBatch): Promise<void> {
    if (this.#state.open === batch) this.#state.open = undefined;
    if (!this.#state.parentDirEnsured) {
      await mkdir(dirname(this.#currentPath), { recursive: true, mode: 0o700 });
      this.#state.parentDirEnsured = true;
    }
    const data = joinChunks(batch.chunks);
    try {
      await writeFile(this.#currentPath, data, { flag: 'a' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.#state.parentDirEnsured = false;
      await mkdir(dirname(this.#currentPath), { recursive: true, mode: 0o700 });
      this.#state.parentDirEnsured = true;
      await writeFile(this.#currentPath, data, { flag: 'a' });
    }
    let size: number;
    try {
      size = statSync(this.#currentPath).size;
    } catch {
      this.#state.parentDirEnsured = false;
      return;
    }
    if (size > this.#maxBytes) {
      try {
        await rename(this.#currentPath, this.#previousPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      }
    }
  }
}

export interface FileSpanExporterOpts {
  projectDir: string;
  home?: string;
  maxBytes: number;
}

export function spansCurrentPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.spansCurrent);
}

export function spansPreviousPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.spansPrevious);
}

export class FileSpanExporter implements SpanExporter {
  readonly #appender: RotatingAppender;
  #shutdown = false;

  constructor(opts: FileSpanExporterOpts) {
    this.#appender = new RotatingAppender({
      currentPath: spansCurrentPath(opts.projectDir, opts.home),
      previousPath: spansPreviousPath(opts.projectDir, opts.home),
      maxBytes: opts.maxBytes,
    });
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this.#shutdown) {
      resultCallback({
        code: ExportResultCode.FAILED,
        error: new Error('FileSpanExporter: export called after shutdown'),
      });
      return;
    }
    if (spans.length === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    const bytes = JsonTraceSerializer.serializeRequest(spans);
    if (!bytes || bytes.byteLength === 0) {
      resultCallback({ code: ExportResultCode.SUCCESS });
      return;
    }
    const payload = new Uint8Array(bytes.byteLength + 1);
    payload.set(bytes);
    payload[bytes.byteLength] = 0x0a;
    this.#appender.append(payload).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (err: unknown) =>
        resultCallback({
          code: ExportResultCode.FAILED,
          error: err instanceof Error ? err : new Error(String(err)),
        }),
    );
  }

  async shutdown(): Promise<void> {
    this.#shutdown = true;
    await this.#appender.drain();
  }

  async forceFlush(): Promise<void> {
    await this.#appender.drain();
  }
}

export const REDACTED_SENTINEL = '[REDACTED]';

export const DEFAULT_MAX_VALUE_BYTES = 4096;

export interface ScrubbingSpanProcessorOpts {
  attributeDenylist: readonly string[];
  maxValueBytes?: number;
}

const KEY_BOUNDARY_CHARS = new Set<string>(['.', '/', '_']);

function keyMatchesDenylist(keyLower: string, denylist: ReadonlySet<string>): boolean {
  if (denylist.has(keyLower)) return true;
  for (const entry of denylist) {
    if (entry.length === 0 || keyLower.length <= entry.length) continue;
    if (!keyLower.endsWith(entry)) continue;
    const boundary = keyLower.charAt(keyLower.length - entry.length - 1);
    if (KEY_BOUNDARY_CHARS.has(boundary)) return true;
  }
  return false;
}

function scrubAttributes(
  attrs: Record<string, unknown>,
  denylist: ReadonlySet<string>,
  maxValueBytes: number,
): void {
  for (const key of Object.keys(attrs)) {
    const value = attrs[key];
    if (value === undefined) continue;
    if (keyMatchesDenylist(key.toLowerCase(), denylist)) {
      attrs[key] = REDACTED_SENTINEL;
      continue;
    }
    if (typeof value === 'string') {
      const size = Buffer.byteLength(value, 'utf-8');
      if (size > maxValueBytes) {
        attrs[key] = `[TRUNCATED:${size}]`;
      }
    }
  }
}

export class ScrubbingSpanProcessor implements SpanProcessor {
  readonly #denylist: ReadonlySet<string>;
  readonly #maxValueBytes: number;

  constructor(opts: ScrubbingSpanProcessorOpts) {
    this.#denylist = new Set(opts.attributeDenylist.map((k) => k.toLowerCase()));
    this.#maxValueBytes = opts.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES;
  }

  onStart(_span: Span, _parentContext: Context): void {}

  onEnd(span: ReadableSpan): void {
    scrubAttributes(
      span.attributes as Record<string, unknown>,
      this.#denylist,
      this.#maxValueBytes,
    );
    for (const event of span.events) {
      if (event.attributes !== undefined) {
        scrubAttributes(
          event.attributes as Record<string, unknown>,
          this.#denylist,
          this.#maxValueBytes,
        );
      }
    }
    for (const link of span.links) {
      if (link.attributes !== undefined) {
        scrubAttributes(
          link.attributes as Record<string, unknown>,
          this.#denylist,
          this.#maxValueBytes,
        );
      }
    }
  }

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}
}

export function logsCurrentPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.logsCurrent);
}

export function logsPreviousPath(brainDir: string, home?: string): string {
  return join(okBrainLogsDir(brainDir, home), BRAIN_DIAGNOSTIC_FILES.logsPrevious);
}

export interface PinoFileSinkOpts {
  projectDir: string;
  home?: string;
  maxBytes: number;
}

export function logAppenderOptions(opts: PinoFileSinkOpts): RotatingAppenderOpts {
  return {
    currentPath: logsCurrentPath(opts.projectDir, opts.home),
    previousPath: logsPreviousPath(opts.projectDir, opts.home),
    maxBytes: opts.maxBytes,
  };
}

export class PinoFileSink extends Writable {
  readonly #appender: RotatingAppender;
  #lastFailureLogAt = 0;
  #suppressedFailures = 0;

  constructor(opts: RotatingAppenderOpts) {
    super({ decodeStrings: false });
    this.#appender = new RotatingAppender(opts);
  }

  _writev(
    chunks: Array<{ chunk: Buffer | string; encoding: BufferEncoding }>,
    callback: (err?: Error | null) => void,
  ): void {
    pinoFileSinkContext.runInAsyncScope((): void => {
      Promise.allSettled(chunks.map(({ chunk }) => this.#appender.append(chunk))).then(
        (results) => {
          for (const result of results) {
            if (result.status === 'rejected') this.#reportWriteFailure(result.reason);
          }
          callback();
        },
      );
    });
  }

  #reportWriteFailure(err: unknown): void {
    const now = Date.now();
    if (now - this.#lastFailureLogAt < 5_000) {
      this.#suppressedFailures++;
      return;
    }
    this.#emitWriteFailure(err instanceof Error ? err.message : String(err), now);
  }

  #emitWriteFailure(error: string, now: number): void {
    const suppressed = this.#suppressedFailures;
    this.#suppressedFailures = 0;
    this.#lastFailureLogAt = now;
    console.error(JSON.stringify({ event: 'pino-file-sink-write-dropped', error, suppressed }));
  }

  async drain(): Promise<void> {
    do {
      await this.#appender.drain();
      if (this.writableLength > 0) await yieldToEventLoop();
    } while (this.writableLength > 0);
    if (this.#suppressedFailures > 0) {
      this.#emitWriteFailure('flushed at drain', Date.now());
    }
  }
}

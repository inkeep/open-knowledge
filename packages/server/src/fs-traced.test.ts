import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { context, metrics, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  classifyFsPath,
  normalizeFsPath,
  tracedCreateWriteStream,
  tracedExchange,
  tracedLink,
} from './fs-traced.ts';

describe('classifyFsPath', () => {
  const root = `${sep}tmp${sep}some-project`;

  test('shadow-repo writes bucket as "shadow-repo"', () => {
    expect(classifyFsPath(`${root}${sep}.git${sep}ok${sep}refs${sep}foo`)).toBe('shadow-repo');
    expect(classifyFsPath(`${root}${sep}.git${sep}ok${sep}HEAD`)).toBe('shadow-repo');
    expect(
      classifyFsPath(`${root}${sep}.git${sep}ok${sep}objects${sep}pack${sep}pack-abc.idx`),
    ).toBe('shadow-repo');
  });

  test('shadow-repo wins over the .lock check (lock-files inside .git/ok stay shadow-repo)', () => {
    expect(classifyFsPath(`${root}${sep}.git${sep}ok${sep}index.lock`)).toBe('shadow-repo');
  });

  test('main .git/ writes (not under .git/ok) bucket as "git"', () => {
    expect(classifyFsPath(`${root}${sep}.git${sep}HEAD`)).toBe('git');
    expect(classifyFsPath(`${root}${sep}.git${sep}objects${sep}pack${sep}pack-abc.idx`)).toBe(
      'git',
    );
  });

  test('.openknowledge/local/server.lock buckets as "lock" (lock check fires before ok-internal)', () => {
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}server.lock`)).toBe('lock');
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}ui.lock`)).toBe('lock');
  });

  test('.openknowledge/local/principal.json buckets as "principal"', () => {
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}principal.json`)).toBe(
      'principal',
    );
  });

  test('conflicts.json or paths under conflicts/ bucket as "conflict"', () => {
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}conflicts.json`)).toBe(
      'conflict',
    );
    expect(
      classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}conflicts${sep}foo.md`),
    ).toBe('conflict');
  });

  test('.openknowledge/local/* general writes bucket as "ok-internal"', () => {
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}config.yml`)).toBe('ok-internal');
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}cache${sep}foo.json`)).toBe(
      'ok-internal',
    );
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}state.json`)).toBe(
      'ok-internal',
    );
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}local${sep}sync-state.json`)).toBe(
      'ok-internal',
    );
  });

  test('.md/.mdx writes UNDER .openknowledge/ bucket as "ok-internal" (not content-md)', () => {
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}AGENTS.md`)).toBe('ok-internal');
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}cache${sep}foo.md`)).toBe(
      'ok-internal',
    );
    expect(classifyFsPath(`${root}${sep}.openknowledge${sep}notes.mdx`)).toBe('ok-internal');
  });

  test('content-md and content-mdx writes bucket as "content-md"', () => {
    expect(classifyFsPath(`${root}${sep}docs${sep}guide.md`)).toBe('content-md');
    expect(classifyFsPath(`${root}${sep}README.mdx`)).toBe('content-md');
  });

  test('unrecognized paths bucket as "other"', () => {
    expect(classifyFsPath(`${root}${sep}other${sep}path.txt`)).toBe('other');
    expect(classifyFsPath(`${root}${sep}package.json`)).toBe('other');
  });
});

describe('tracedCreateWriteStream', () => {
  const ALLOWED_WRITE_STREAM_ATTRIBUTE_KEYS = new Set([
    'fs.operation',
    'fs.path',
    'fs.path.role',
    'fs.bytes',
  ]);

  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let dir: string;

  const writeStreamSpans = (): ReadableSpan[] =>
    exporter.getFinishedSpans().filter((s) => s.name === 'fs.createWriteStream');

  const closed = (stream: ReturnType<typeof tracedCreateWriteStream>): Promise<void> =>
    stream.closed
      ? Promise.resolve()
      : new Promise((resolveClose) => stream.once('close', () => resolveClose()));

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    dir = mkdtempSync(resolve(tmpdir(), 'ok-traced-write-stream-'));
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
    rmSync(dir, { recursive: true, force: true });
  });

  test('a completed write emits one span carrying the bytes it wrote', async () => {
    const path = resolve(dir, 'staged.bin');
    const payload = 'x'.repeat(4096);
    const stream = tracedCreateWriteStream(path);
    stream.end(payload);
    await closed(stream);

    const spans = writeStreamSpans();
    expect(spans).toHaveLength(1);
    const attrs = spans[0]?.attributes ?? {};
    expect(attrs['fs.operation']).toBe('createWriteStream');
    expect(attrs['fs.path.role']).toBe(classifyFsPath(path));
    expect(attrs['fs.bytes']).toBe(Buffer.byteLength(payload));
    expect(readFileSync(path, 'utf8')).toBe(payload);
  });

  test('the span path is normalized and never carries the absolute path', async () => {
    const path = resolve(dir, 'staged.bin');
    const stream = tracedCreateWriteStream(path);
    stream.end('bytes');
    await closed(stream);

    const attrs = writeStreamSpans()[0]?.attributes ?? {};
    expect(attrs['fs.path']).toBe(normalizeFsPath(path));
    expect(attrs['fs.path']).not.toBe(path);
    expect(String(attrs['fs.path'])).not.toContain(dir);
    expect(new Set(Object.keys(attrs))).toEqual(ALLOWED_WRITE_STREAM_ATTRIBUTE_KEYS);
  });

  test('the span stays open while the stream is still writing', async () => {
    const path = resolve(dir, 'staged.bin');
    const stream = tracedCreateWriteStream(path);
    stream.write('partial');
    await new Promise((r) => setImmediate(r));
    expect(writeStreamSpans()).toHaveLength(0);

    stream.end();
    await closed(stream);
    expect(writeStreamSpans()).toHaveLength(1);
  });

  test('a stream that fails to open ends its span with an error status', async () => {
    const path = resolve(dir, 'absent-dir', 'staged.bin');
    const stream = tracedCreateWriteStream(path);
    const failure = new Promise<NodeJS.ErrnoException>((resolveErr) =>
      stream.once('error', resolveErr),
    );
    stream.end('bytes');
    expect((await failure).code).toBe('ENOENT');
    await closed(stream);

    const spans = writeStreamSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]?.events.map((e) => e.name)).toContain('exception');
    expect(spans[0]?.attributes['fs.bytes']).toBe(0);
  });
});

describe('tracedExchange', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  const dir = resolve(tmpdir(), 'ok-traced-exchange');

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  test.each([true, false])(
    'an exchange span records both normalized paths and whether the names were swapped (%s)',
    async (swapped) => {
      const from = resolve(dir, 'note.md.publication-capture.tmp.1');
      const to = resolve(dir, 'note.md');
      expect(await tracedExchange(from, to, async () => swapped)).toBe(swapped);
      const spans = exporter.getFinishedSpans().filter((span) => span.name === 'fs.exchange');
      expect(spans).toHaveLength(1);
      expect(spans[0]?.attributes).toEqual({
        'fs.operation': 'exchange',
        'fs.path': normalizeFsPath(to),
        'fs.path.role': classifyFsPath(to),
        'fs.source_path': normalizeFsPath(from),
        'fs.exchanged': swapped,
      });
      expect(JSON.stringify(spans[0]?.attributes)).not.toContain(dir);
    },
  );
});

describe('tracedLink', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let dir: string;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    dir = mkdtempSync(resolve(tmpdir(), 'ok-traced-link-'));
  });

  afterEach(async () => {
    rmSync(dir, { recursive: true, force: true });
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  test('a link span records both normalized paths and the new name shares the file', async () => {
    const existing = resolve(dir, 'note.md');
    const created = resolve(dir, 'note.md.publication-capture.tmp.1');
    writeFileSync(existing, 'page');
    await tracedLink(existing, created);
    expect(lstatSync(created).ino).toBe(lstatSync(existing).ino);
    const spans = exporter.getFinishedSpans().filter((span) => span.name === 'fs.link');
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes).toEqual({
      'fs.operation': 'link',
      'fs.path': normalizeFsPath(created),
      'fs.path.role': classifyFsPath(created),
      'fs.source_path': normalizeFsPath(existing),
    });
    expect(JSON.stringify(spans[0]?.attributes)).not.toContain(dir);
  });
});

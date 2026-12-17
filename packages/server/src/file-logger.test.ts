import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Logger as PinoLoggerInstance } from 'pino';
import pino from 'pino';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { folderModeDeniesWrites } from '../../../test-support/capabilities.test-helper.ts';
import {
  closeFileLogger,
  createFileLogger,
  type FileLoggerOptions,
  flushFileLogger,
  MAX_FILE_SIZE,
} from './file-logger.ts';

const TEST_DIR = join(tmpdir(), `ok-file-logger-test-${process.pid}`);

afterEach(() => {
  try {
    rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {}
});

function openedFileLogger(opts: FileLoggerOptions): PinoLoggerInstance {
  const logger = createFileLogger(opts);
  if (logger === undefined) throw new Error(`log file ${opts.filePath} did not open`);
  return logger;
}

const permissionsDenyWrites = folderModeDeniesWrites();

const noPruneTimer = (() => ({ unref() {} })) as unknown as typeof setTimeout;

function readOnlyDirectory(name: string): string {
  const dir = join(TEST_DIR, name);
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(dir, { mode: 0o500 });
  return dir;
}

describe('file logger', () => {
  test('pino.destination writes NDJSON to file', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'test.log');
    const dest = pino.destination({ dest: filePath, sync: true });
    const logger = pino(
      { base: { project: 'my-project' }, timestamp: pino.stdTimeFunctions.isoTime },
      dest,
    );
    logger.info({ foo: 'bar' }, 'hello');
    dest.flushSync();
    const content = Bun.file(filePath).text();
    await expect(content).resolves.toContain('"msg":"hello"');
  });

  test('brain field is included in records', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'test-project.log');
    const dest = pino.destination({ dest: filePath, sync: true });
    const logger = pino(
      { base: { project: 'test-slug' }, timestamp: pino.stdTimeFunctions.isoTime },
      dest,
    );
    logger.info({}, 'check');
    dest.flushSync();
    const content = Bun.file(filePath).text();
    await expect(content).resolves.toContain('"project":"test-slug"');
  });

  test('redact config censors sensitive top-level fields', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'test-redact.log');
    const dest = pino.destination({ dest: filePath, sync: true });
    const logger = pino(
      {
        redact: { paths: ['authorization', '*.authorization'], censor: '[REDACTED]' },
        timestamp: pino.stdTimeFunctions.isoTime,
      },
      dest,
    );
    logger.info({ authorization: 'Bearer sk-secret123' }, 'auth check');
    dest.flushSync();
    const content = Bun.file(filePath).text();
    await expect(content).resolves.toContain('[REDACTED]');
  });

  test('rotation renames when file exceeds 5MB', () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'big.log');
    const padding = `${'x'.repeat(1024)}\n`;
    let content = '';
    for (let i = 0; i < 5200; i++) content += padding;
    writeFileSync(filePath, content);
    expect(statSync(filePath).size).toBeGreaterThan(MAX_FILE_SIZE);

    createFileLogger({ name: 'big', filePath });

    const files = readdirSync(TEST_DIR).filter((f: string) => f.startsWith('big.log'));
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files).toContain('big.log.1');
  });

  test('opens the destination synchronously so same-tick process.exit cannot race the open', () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'sync-open.log');
    const logger = openedFileLogger({ name: 'sync-open', filePath });
    const stream = (logger as unknown as Record<symbol, { fd: number; flushSync: () => void }>)[
      pino.symbols.streamSym
    ];
    expect(stream.fd).toBeGreaterThanOrEqual(0);
    expect(() => stream.flushSync()).not.toThrow();
  });

  test('createFileLogger unrefs the deferred prune timer so it never blocks process exit', () => {
    mkdirSync(TEST_DIR, { recursive: true });
    let unrefCalls = 0;
    let scheduledMs: number | undefined;
    const fakeSetTimeout = ((_cb: () => void, ms?: number) => {
      scheduledMs = ms;
      return {
        unref() {
          unrefCalls += 1;
          return this;
        },
      };
    }) as unknown as typeof setTimeout;

    createFileLogger({
      name: 'unref-contract',
      filePath: join(TEST_DIR, 'unref.log'),
      _setTimeout: fakeSetTimeout,
    });

    expect(unrefCalls).toBe(1);
    expect(scheduledMs).toBe(5000);
  });

  test('flushFileLogger persists a record logged immediately before exit', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'flush.log');
    const prev = process.env.OPENKNOWLEDGE_LOG_LEVEL;
    process.env.OPENKNOWLEDGE_LOG_LEVEL = 'info';
    try {
      const logger = openedFileLogger({ name: 'flush', filePath });
      logger.warn({ outcome: 'absent', host: 'github.com' }, '[auth] git-credential get');
      await flushFileLogger(logger);
      const content = readFileSync(filePath, 'utf8');
      expect(content).toContain('git-credential get');
      expect(content).toContain('"outcome":"absent"');
    } finally {
      if (prev === undefined) delete process.env.OPENKNOWLEDGE_LOG_LEVEL;
      else process.env.OPENKNOWLEDGE_LOG_LEVEL = prev;
    }
  });

  test.skipIf(!permissionsDenyWrites)('a log file that cannot be opened yields no logger', () => {
    const readOnlyDir = readOnlyDirectory('read-only');
    expect(
      createFileLogger({ name: 'blocked', filePath: join(readOnlyDir, 'blocked.log') }),
    ).toBeUndefined();
    expect(readdirSync(readOnlyDir)).toEqual([]);
  });

  test.skipIf(!permissionsDenyWrites)(
    'a writable log file opens when the default logs folder cannot be created',
    () => {
      vi.stubEnv('HOME', readOnlyDirectory('read-only-home'));
      vi.stubEnv('OPENKNOWLEDGE_LOG_LEVEL', 'info');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const filePath = join(TEST_DIR, 'explicit.log');
      const logger = openedFileLogger({ name: 'explicit', filePath, _setTimeout: noPruneTimer });
      const stream = (logger as unknown as Record<symbol, { end: () => void }>)[
        pino.symbols.streamSym
      ];
      onTestFinished(() => stream.end());
      logger.error('written');
      expect(readFileSync(filePath, 'utf8')).toContain('written');
    },
  );

  test.skipIf(!permissionsDenyWrites)(
    'the default log yields no logger when its folder cannot be created',
    () => {
      vi.stubEnv('HOME', readOnlyDirectory('read-only-home'));
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      expect(createFileLogger({ name: 'cli', _setTimeout: noPruneTimer })).toBeUndefined();
    },
  );

  test('a log path through a regular file still throws', () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const notAFolder = join(TEST_DIR, 'not-a-folder');
    writeFileSync(notAFolder, '');
    expect(() =>
      createFileLogger({ name: 'blocked', filePath: join(notAFolder, 'blocked.log') }),
    ).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(ENOTDIR|EEXIST)$/) }));
  });

  test('flushFileLogger(undefined) resolves without throwing', async () => {
    await expect(flushFileLogger(undefined)).resolves.toBeUndefined();
  });

  function makeFakeLogger(stream: unknown): PinoLoggerInstance {
    return { [pino.symbols.streamSym]: stream } as unknown as PinoLoggerInstance;
  }

  test("flushFileLogger waits for 'ready' when the fd is not open yet, then flushes", async () => {
    let flushed = false;
    let readyCb: (() => void) | undefined;
    const stream = {
      fd: -1,
      flushSync: () => {
        flushed = true;
      },
      once: (event: string, cb: () => void) => {
        if (event === 'ready') readyCb = cb;
      },
    };

    const p = flushFileLogger(makeFakeLogger(stream), 5000);
    expect(flushed).toBe(false);
    expect(typeof readyCb).toBe('function');

    readyCb?.();
    await p;
    expect(flushed).toBe(true);
  });

  test('flushFileLogger resolves within the bound when the stream never becomes ready', async () => {
    let flushed = false;
    const stream = {
      fd: -1,
      flushSync: () => {
        flushed = true;
      },
      once: (_event: string, _cb: () => void) => {},
    };

    const start = Date.now();
    await flushFileLogger(makeFakeLogger(stream), 30);
    const elapsed = Date.now() - start;
    expect(flushed).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });

  test('flushFileLogger flushes immediately when the fd is already open', async () => {
    let flushed = false;
    const stream = {
      fd: 7,
      flushSync: () => {
        flushed = true;
      },
      once: () => {
        throw new Error('should not wait for ready when fd is already open');
      },
    };
    await flushFileLogger(makeFakeLogger(stream), 5000);
    expect(flushed).toBe(true);
  });

  test('closeFileLogger flushes, waits for stream close, cancels the prune timer, and reports timeout when close never fires', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const filePath = join(TEST_DIR, 'close.log');
    let pruneFired = false;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    const logger = openedFileLogger({
      name: 'close',
      filePath,
      additionalOptions: { level: 'info' },
      _setTimeout: ((cb: () => void) => {
        scheduled = setTimeout(() => {
          pruneFired = true;
          cb();
        }, 25);
        return scheduled;
      }) as unknown as typeof setTimeout,
    });
    logger.info({ step: 'before-close' }, 'closing log');
    const stream = (
      logger as unknown as Record<
        symbol,
        { destroyed?: boolean; once: (event: string, cb: () => void) => void }
      >
    )[pino.symbols.streamSym];
    let closeEventFired = false;
    stream.once('close', () => {
      closeEventFired = true;
    });

    expect(await closeFileLogger(logger)).toBe(true);
    expect(closeEventFired).toBe(true);
    expect(stream.destroyed).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toContain('"msg":"closing log"');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(pruneFired).toBe(false);
    if (scheduled) clearTimeout(scheduled);

    const hungStream = {
      destroyed: false,
      flushSync: () => {},
      destroy: () => {},
      once: (_event: string, _cb: () => void) => {},
    };
    expect(await closeFileLogger(makeFakeLogger(hungStream), 30)).toBe(false);
  });
});

describe('logs dir per channel', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test('importing under an unsupported OPENKNOWLEDGE_CHANNEL does not throw', async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'bogus');
    vi.resetModules();
    const mod = await import('./file-logger.ts');
    expect(() => mod.getLogsDir()).toThrow(/OPENKNOWLEDGE_CHANNEL/);
  });

  test('Beta resolves logs under ~/.openknowledge-beta/logs', async () => {
    vi.stubEnv('HOME', '/tmp/ok-logs-home');
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    vi.resetModules();
    const { getLogsDir } = await import('./file-logger.ts');
    expect(getLogsDir()).toBe(join('/tmp/ok-logs-home', '.openknowledge-beta', 'logs'));
  });
});

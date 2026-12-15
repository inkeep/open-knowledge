import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { folderFileAt, type Utf8VerdictCache } from './folder-route-scope.ts';
import { PinoLogger } from './logger.ts';

const CACHE_LIMIT = 65_536;

describe('the UTF-8 verdict cache a folder router keeps', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ok-utf8-cache-'));
  });

  afterEach(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  test('stays bounded as paths it no longer sees pile up, keeps the path read most recently, and a path it dropped still reads as UTF-8', () => {
    for (const name of ['hot.md', 'cold.md', 'new.md']) writeFileSync(join(folder, name), '# A\n');
    const cache: Utf8VerdictCache = new Map();
    const readsAsUtf8 = (relPath: string) => folderFileAt(folder, relPath, cache).readsAsUtf8?.();

    expect(readsAsUtf8('hot.md')).toBe(true);
    expect(readsAsUtf8('cold.md')).toBe(true);
    for (let index = cache.size; index < CACHE_LIMIT; index++) {
      cache.set(`gone/${index}.md`, { fingerprint: 'gone', utf8: true });
    }
    expect(readsAsUtf8('hot.md')).toBe(true);
    expect(readsAsUtf8('new.md')).toBe(true);

    expect(cache.size).toBeLessThanOrEqual(CACHE_LIMIT);
    expect(cache.has('hot.md')).toBe(true);
    expect(readsAsUtf8('cold.md')).toBe(true);
    expect(cache.size).toBeLessThanOrEqual(CACHE_LIMIT);
  });
});

describe('a file the folder router cannot read', () => {
  let folder: string;

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'ok-route-read-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(folder, { recursive: true, force: true });
  });

  test('is reported once per error code until a read of it succeeds, whichever read failed', () => {
    const warned = vi.spyOn(PinoLogger.prototype, 'warn');
    const reports = () =>
      warned.mock.calls
        .filter(([, message]) => message.startsWith('a file could not be read while deciding'))
        .map(([data]) => data);
    writeFileSync(join(folder, 'x.md'), '# A\n');
    const file = folderFileAt(folder, 'x.md/inner.md');

    for (let round = 0; round < 3; round++) {
      expect(file.readSize?.()).toBeUndefined();
      expect(file.readsAsUtf8?.()).toBeUndefined();
    }
    expect(reports()).toEqual([{ relPath: 'x.md/inner.md', code: 'ENOTDIR' }]);

    rmSync(join(folder, 'x.md'));
    expect(file.readSize?.()).toBeNull();
    expect(file.readsAsUtf8?.()).toBeUndefined();
    writeFileSync(join(folder, 'x.md'), '# A\n');
    expect(file.readSize?.()).toBeUndefined();

    expect(reports()).toEqual([
      { relPath: 'x.md/inner.md', code: 'ENOTDIR' },
      { relPath: 'x.md/inner.md', code: 'ENOTDIR' },
    ]);
  });

  test('a file whose size reads but whose bytes cannot be opened is reported once across consults', async () => {
    const warned = vi.spyOn(PinoLogger.prototype, 'warn');
    const reports = () =>
      warned.mock.calls
        .filter(([, message]) => message.startsWith('a file could not be read while deciding'))
        .map(([data]) => data);
    const server: Server = createServer();
    await new Promise<void>((listening) => server.listen(join(folder, 's.md'), listening));
    onTestFinished(() => new Promise<void>((closed) => server.close(() => closed())));
    const file = folderFileAt(folder, 's.md');

    for (let round = 0; round < 4; round++) {
      expect(file.readSize?.()).toBeUndefined();
      expect(file.readsAsUtf8?.()).toBeUndefined();
    }

    expect(reports()).toEqual([expect.objectContaining({ relPath: 's.md' })]);
  });
});

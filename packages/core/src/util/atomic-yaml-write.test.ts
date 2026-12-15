import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type AtomicWriteOptions,
  atomicWriteBytes,
  atomicWriteFile,
  atomicWriteFileSync,
  renameSyncWithRetries,
} from './atomic-yaml-write.ts';

let testDir: string;
let target: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'ok-atomic-write-'));
  target = join(testDir, 'state.yml');
});

afterEach(() => {
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true });
});

function orphanTmps(): string[] {
  return readdirSync(testDir).filter((f) => f.startsWith('state.yml.tmp.'));
}

function writeAsWindows(content: string, options: AtomicWriteOptions): Promise<void> {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    return atomicWriteFile(target, content, options);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
}

test('publishes after a Windows reader temporarily blocks replacement', async () => {
  writeFileSync(target, 'original');
  const refused = Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  const publish = vi.fn(rename).mockRejectedValueOnce(refused);

  await expect(
    writeAsWindows('replacement', { fs: { writeFile, rename: publish } }),
  ).resolves.toBeUndefined();
  expect(readFileSync(target, 'utf-8')).toBe('replacement');
  expect(orphanTmps()).toEqual([]);
});

test('preserves the Windows rename error when the precommit callback changes live state', async () => {
  writeFileSync(target, 'original');
  const refused = Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  const publish = vi.fn(rename).mockRejectedValueOnce(refused);
  let live = 'ours';

  await expect(
    writeAsWindows('replacement', {
      fs: { writeFile, rename: publish },
      beforeRename: () => {
        if (live !== 'ours') throw new Error('the live document changed');
        live = 'replacement';
      },
    }),
  ).rejects.toBe(refused);
  expect(live).toBe('replacement');
  expect(readFileSync(target, 'utf-8')).toBe('original');
  expect(orphanTmps()).toEqual([]);
});

test('preserves the original target after Windows keeps refusing replacement', async () => {
  writeFileSync(target, 'original');
  const refused = Object.assign(new Error('sharing violation'), { code: 'EPERM' });
  const publish = vi.fn(rename).mockRejectedValue(refused);

  await expect(writeAsWindows('replacement', { fs: { writeFile, rename: publish } })).rejects.toBe(
    refused,
  );
  expect(publish).toHaveBeenCalledTimes(8);
  expect(readFileSync(target, 'utf-8')).toBe('original');
  expect(orphanTmps()).toEqual([]);
});

describe('atomicWriteFileSync — sequential', () => {
  test('writes content atomically; target exists with correct bytes', () => {
    atomicWriteFileSync(target, 'hello\n');
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('hello\n');
  });

  test('overwrites existing file via rename(2)', () => {
    atomicWriteFileSync(target, 'first\n');
    atomicWriteFileSync(target, 'second\n');
    expect(readFileSync(target, 'utf-8')).toBe('second\n');
  });

  test('leaves no orphan .tmp siblings on happy path', () => {
    atomicWriteFileSync(target, 'x');
    expect(orphanTmps()).toEqual([]);
  });
});

describe('atomicWriteFileSync — failure cleanup', () => {
  test('cleans tmp when rename fails because target is a non-empty dir', () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'occupant'), 'x');

    expect(() => atomicWriteFileSync(target, 'new content')).toThrow();
    expect(orphanTmps()).toEqual([]);
  });

  test('cleans tmp when writeFileSync fails because parent dir is missing', () => {
    const missing = join(testDir, 'no', 'such', 'dir', 'state.yml');
    expect(() => atomicWriteFileSync(missing, 'x')).toThrow();
    expect(orphanTmps()).toEqual([]);
  });
});

describe('atomicWriteFile (async) — sequential', () => {
  test('writes content atomically; target exists with correct bytes', async () => {
    await atomicWriteFile(target, 'hello\n');
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('hello\n');
  });

  test('leaves no orphan .tmp siblings on happy path', async () => {
    await atomicWriteFile(target, 'x');
    expect(orphanTmps()).toEqual([]);
  });
});

describe('atomicWriteFile (async) — the check before the rename', () => {
  test('runs after the temp file is written and before the target is replaced', async () => {
    writeFileSync(target, 'before\n');
    const seen: Array<{ target: string; tmps: number }> = [];
    await atomicWriteFile(target, 'after\n', {
      beforeRename: () => {
        seen.push({ target: readFileSync(target, 'utf-8'), tmps: orphanTmps().length });
      },
    });
    expect(seen).toEqual([{ target: 'before\n', tmps: 1 }]);
    expect(readFileSync(target, 'utf-8')).toBe('after\n');
  });

  test('a check that throws leaves the target untouched and removes the temp file', async () => {
    writeFileSync(target, 'outside\n');
    await expect(
      atomicWriteFile(target, 'ours\n', {
        beforeRename: () => {
          throw new Error('the target moved');
        },
      }),
    ).rejects.toThrow('the target moved');
    expect(readFileSync(target, 'utf-8')).toBe('outside\n');
    expect(orphanTmps()).toEqual([]);
  });
});

describe('atomicWriteFile (async) — failure cleanup', () => {
  test('cleans tmp when rename fails because target is a non-empty dir', async () => {
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'occupant'), 'x');

    await expect(atomicWriteFile(target, 'new content')).rejects.toThrow();
    expect(orphanTmps()).toEqual([]);
  });

  test('cleans tmp when writeFile fails because parent dir is missing', async () => {
    const missing = join(testDir, 'no', 'such', 'dir', 'state.yml');
    await expect(atomicWriteFile(missing, 'x')).rejects.toThrow();
    expect(orphanTmps()).toEqual([]);
  });
});

describe('atomicWriteFileSync — crash-orphan sweep', () => {
  test('unlinks stale .tmp siblings of the target', () => {
    const ancientTmp = join(testDir, 'state.yml.tmp.ancient-uuid');
    writeFileSync(ancientTmp, 'crashed mid-write');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(ancientTmp, ancient, ancient);

    atomicWriteFileSync(target, 'new');
    expect(existsSync(ancientTmp)).toBe(false);
    expect(readFileSync(target, 'utf-8')).toBe('new');
  });

  test('preserves recent .tmp siblings of the target (concurrent writers)', () => {
    const freshTmp = join(testDir, 'state.yml.tmp.in-flight-uuid');
    writeFileSync(freshTmp, 'concurrent writer');

    atomicWriteFileSync(target, 'new');
    expect(existsSync(freshTmp)).toBe(true);
    expect(readFileSync(freshTmp, 'utf-8')).toBe('concurrent writer');
  });

  test('does not sweep stale .tmp siblings of unrelated targets', () => {
    const unrelatedTmp = join(testDir, 'other.yml.tmp.ancient-uuid');
    writeFileSync(unrelatedTmp, 'unrelated');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(unrelatedTmp, ancient, ancient);

    atomicWriteFileSync(target, 'new');
    expect(existsSync(unrelatedTmp)).toBe(true);
  });
});

describe('atomicWriteFile (async) — crash-orphan sweep', () => {
  test('unlinks stale .tmp siblings of the target', async () => {
    const ancientTmp = join(testDir, 'state.yml.tmp.ancient-uuid');
    writeFileSync(ancientTmp, 'crashed mid-write');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(ancientTmp, ancient, ancient);

    await atomicWriteFile(target, 'new');
    expect(existsSync(ancientTmp)).toBe(false);
    expect(readFileSync(target, 'utf-8')).toBe('new');
  });

  test('preserves recent .tmp siblings of the target (concurrent writers)', async () => {
    const freshTmp = join(testDir, 'state.yml.tmp.in-flight-uuid');
    writeFileSync(freshTmp, 'concurrent writer');

    await atomicWriteFile(target, 'new');
    expect(existsSync(freshTmp)).toBe(true);
  });

  test('does not sweep stale .tmp siblings of unrelated targets', async () => {
    const unrelatedTmp = join(testDir, 'other.yml.tmp.ancient-uuid');
    writeFileSync(unrelatedTmp, 'unrelated');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(unrelatedTmp, ancient, ancient);

    await atomicWriteFile(target, 'new');
    expect(existsSync(unrelatedTmp)).toBe(true);
  });

  test('can skip the directory sweep while a finite-staleness lock is held', async () => {
    const ancientTmp = join(testDir, 'state.yml.tmp.ancient-uuid');
    writeFileSync(ancientTmp, 'crashed mid-write');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(ancientTmp, ancient, ancient);

    await atomicWriteFile(target, 'new', { sweepStaleTmps: false });

    expect(existsSync(ancientTmp)).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('new');
  });
});

describe('atomicWriteBytes', () => {
  const INVALID_UTF8 = Uint8Array.from([0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0xed, 0xa0, 0x80]);

  test('invalid UTF-8 bytes land byte-exact with no temp residue', async () => {
    await atomicWriteBytes(target, INVALID_UTF8);

    expect([...readFileSync(target)]).toEqual([
      0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0xed, 0xa0, 0x80,
    ]);
    expect(orphanTmps()).toEqual([]);
  });

  test('replaces an existing file with the new bytes', async () => {
    writeFileSync(target, 'old text');

    await atomicWriteBytes(target, INVALID_UTF8);

    expect([...readFileSync(target)]).toEqual([
      0xff, 0xfe, 0x00, 0xc3, 0x28, 0x80, 0xed, 0xa0, 0x80,
    ]);
  });

  test('a failed rename unlinks the temp and leaves the target untouched', async () => {
    writeFileSync(target, 'original');
    let tempSeenBeforeRename: string[] = [];

    await expect(
      atomicWriteBytes(target, INVALID_UTF8, {
        fs: {
          writeFile: async (path, content, opts) => writeFileSync(path, content, opts),
          rename: async () => {
            tempSeenBeforeRename = orphanTmps();
            throw new Error('rename refused');
          },
        },
      }),
    ).rejects.toThrow('rename refused');

    expect(tempSeenBeforeRename).toHaveLength(1);
    expect(orphanTmps()).toEqual([]);
    expect(readFileSync(target, 'utf-8')).toBe('original');
  });

  test('sweeps stale temps of the target before writing', async () => {
    const ancientTmp = join(testDir, 'state.yml.tmp.ancient-uuid');
    writeFileSync(ancientTmp, 'crashed mid-write');
    const ancient = new Date('2000-01-01T00:00:00Z');
    utimesSync(ancientTmp, ancient, ancient);

    await atomicWriteBytes(target, Uint8Array.from([0x80]));

    expect(existsSync(ancientTmp)).toBe(false);
    expect([...readFileSync(target)]).toEqual([0x80]);
  });
});

test('a sync rename that Windows refuses while a reader holds the file is retried until it succeeds', () => {
  const calls: string[] = [];
  renameSyncWithRetries(
    'a',
    'b',
    () => {
      calls.push('rename');
      if (calls.length < 3) throw Object.assign(new Error('busy'), { code: 'EPERM' });
    },
    'win32',
  );
  expect(calls).toHaveLength(3);
});

test('a sync rename fails at once on an error that waiting cannot fix', () => {
  const calls: string[] = [];
  expect(() =>
    renameSyncWithRetries(
      'a',
      'b',
      () => {
        calls.push('rename');
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
      'win32',
    ),
  ).toThrow('gone');
  expect(calls).toHaveLength(1);
});

test('a sync rename Windows keeps refusing gives up after its bounded attempts', () => {
  const calls: string[] = [];
  expect(() =>
    renameSyncWithRetries(
      'a',
      'b',
      () => {
        calls.push('rename');
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      },
      'win32',
    ),
  ).toThrow('busy');
  expect(calls).toHaveLength(8);
});

test('outside Windows a refused sync rename fails on the first attempt', () => {
  const calls: string[] = [];
  expect(() =>
    renameSyncWithRetries(
      'a',
      'b',
      () => {
        calls.push('rename');
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      'linux',
    ),
  ).toThrow('denied');
  expect(calls).toHaveLength(1);
});

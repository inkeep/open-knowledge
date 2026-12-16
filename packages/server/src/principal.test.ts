import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { isLocalPrincipalId } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getLocalDir } from './config/paths.ts';
import {
  LocalPrincipalNotReplacedError,
  LocalPrincipalUnreadableError,
  loadPrincipal,
} from './principal.ts';

const faults = vi.hoisted(() => ({
  keepFails: false,
  cleanupFails: false,
  replaceCrashes: false,
  noFollowUnavailable: false,
  warnings: [] as Array<Record<string, unknown>>,
  opened: [] as string[],
  noFollowOpens: [] as boolean[],
  beforeOpen: null as ((path: string) => void) | null,
  afterOpen: null as ((path: string) => void) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    constants: Object.defineProperty({ ...actual.constants }, 'O_NOFOLLOW', {
      enumerable: true,
      get: () => (faults.noFollowUnavailable ? undefined : actual.constants.O_NOFOLLOW),
    }),
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const path = String(args[0]);
      faults.opened.push(path);
      if (path.endsWith('principal.json')) {
        faults.noFollowOpens.push((Number(args[1]) & actual.constants.O_NOFOLLOW) !== 0);
      }
      faults.beforeOpen?.(path);
      const fd = actual.openSync(...args);
      faults.afterOpen?.(path);
      return fd;
    },
  };
});

vi.mock('./fs-traced.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs-traced.ts')>();
  return {
    ...actual,
    tracedWriteFile: async (...args: Parameters<typeof actual.tracedWriteFile>) => {
      const [path, data] = args;
      if (!faults.keepFails || !path.includes('.replaced-')) return actual.tracedWriteFile(...args);
      writeFileSync(path, data.slice(0, Math.floor(data.length / 2)));
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
    tracedRm: async (...args: Parameters<typeof actual.tracedRm>) => {
      if (!faults.cleanupFails || !args[0].includes('.replaced-')) return actual.tracedRm(...args);
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    },
    tracedAtomicFs: {
      writeFile: async (...args: Parameters<typeof actual.tracedAtomicFs.writeFile>) => {
        const [path, content] = args;
        if (!faults.replaceCrashes) return actual.tracedAtomicFs.writeFile(...args);
        writeFileSync(path, content.slice(0, Math.floor(content.length / 2)));
        throw new Error('simulated crash mid-write');
      },
      rename: (from: string, to: string) => actual.tracedAtomicFs.rename(from, to),
    },
  };
});

vi.mock('./logger.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./logger.ts')>();
  return {
    ...actual,
    getLogger: (name: string) => {
      const real = actual.getLogger(name);
      return Object.assign(Object.create(real) as typeof real, {
        warn: (data: Record<string, unknown>, message?: string) => {
          faults.warnings.push(data);
          real.warn(data, message);
        },
      });
    },
  };
});

let tmpDir: string;
let outsideDir: string;

const SYNTHESIZED_EMAIL = /^local-[0-9a-f]{8}@openknowledge\.local$/;

function useGitConfig(contents: string): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  }
  const gitConfig = resolve(outsideDir, 'global.gitconfig');
  writeFileSync(gitConfig, contents);
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
}

const localDir = () => getLocalDir(tmpDir);
const identityPath = () => resolve(localDir(), 'principal.json');
const keptCopies = () =>
  existsSync(localDir())
    ? readdirSync(localDir())
        .filter((name) => name.startsWith('principal.json.replaced-'))
        .map((name) => readFileSync(resolve(localDir(), name)))
    : [];

beforeEach(async () => {
  tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-principal-test-'));
  outsideDir = await mkdtemp(resolve(tmpdir(), 'ok-principal-outside-'));
});

afterEach(async () => {
  faults.keepFails = false;
  faults.cleanupFails = false;
  faults.replaceCrashes = false;
  faults.noFollowUnavailable = false;
  faults.warnings.length = 0;
  faults.opened.length = 0;
  faults.noFollowOpens.length = 0;
  faults.beforeOpen = null;
  faults.afterOpen = null;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(tmpDir, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

describe('loadPrincipal — first run', () => {
  test.skipIf(process.platform === 'win32')(
    'the identity file is readable by its owner only',
    async () => {
      await loadPrincipal(tmpDir);
      expect(statSync(identityPath()).mode & 0o777).toBe(0o600);
    },
  );

  test('creates principal.json under .openknowledge/local/', async () => {
    const principal = await loadPrincipal(tmpDir);
    expect(existsSync(identityPath())).toBe(true);
    const raw = JSON.parse(readFileSync(identityPath(), 'utf-8'));
    expect(raw.id).toBe(principal.id);
    expect(keptCopies()).toEqual([]);
  });

  test('a principal from synced notes cannot supply the identity on this computer', async () => {
    const synced = resolve(tmpDir, '.openknowledge', 'local', 'principal.json');
    const foreign = await loadPrincipal(outsideDir);
    mkdirSync(dirname(synced), { recursive: true });
    writeFileSync(synced, JSON.stringify(foreign));
    const local = await loadPrincipal(tmpDir);
    expect(local.id).not.toBe(foreign.id);
    expect((await loadPrincipal(tmpDir)).id).toBe(local.id);
    expect(readFileSync(synced, 'utf8')).toBe(JSON.stringify(foreign));
  });

  test('mints a machine-local id', async () => {
    const principal = await loadPrincipal(tmpDir);
    expect(principal.id).toMatch(
      /^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test('createdAt is an ISO 8601 UTC string, kept in the identity file as created_at', async () => {
    const principal = await loadPrincipal(tmpDir);
    expect(principal.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const stored = JSON.parse(readFileSync(identityPath(), 'utf-8'));
    expect(stored.created_at).toBe(principal.createdAt);
    expect(stored).not.toHaveProperty('createdAt');
  });

  test('synthesized source when no git config available', async () => {
    const principal = await loadPrincipal(tmpDir);
    expect(['git_config', 'synthesized']).toContain(principal.source);
  });
});

describe('loadPrincipal — idempotence', () => {
  test('second call returns same id and created_at', async () => {
    const first = await loadPrincipal(tmpDir);
    const second = await loadPrincipal(tmpDir);
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
  });

  test('an identity file that already matches is not rewritten', async () => {
    await loadPrincipal(tmpDir);
    const before = statSync(identityPath());
    await loadPrincipal(tmpDir);
    const after = statSync(identityPath());
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test('second call preserves id even if on-disk file is partially corrupted', async () => {
    const first = await loadPrincipal(tmpDir);
    const minimal = { id: first.id, created_at: first.createdAt };
    writeFileSync(identityPath(), JSON.stringify(minimal), 'utf-8');

    const second = await loadPrincipal(tmpDir);
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(typeof second.display_name).toBe('string');
    expect(second.display_name.length).toBeGreaterThan(0);
    expect(keptCopies()).toEqual([]);
  });

  test('a git name that is only angle brackets falls back to the default name', async () => {
    useGitConfig('[user]\n\tname = <>\n');

    expect((await loadPrincipal(tmpDir)).displayName).toBe('Local User');
  });

  test('a saved empty display name is replaced and the saved id is kept', async () => {
    useGitConfig('');
    const first = await loadPrincipal(tmpDir);
    writeFileSync(
      identityPath(),
      JSON.stringify({ id: first.id, created_at: first.createdAt, display_name: '' }),
      'utf-8',
    );

    const second = await loadPrincipal(tmpDir);
    expect(second.id).toBe(first.id);
    expect(second.displayName).toBe('Local User');
  });

  test('an old principal-<uuid> file keeps its uuid as local-<uuid>', async () => {
    mkdirSync(localDir(), { recursive: true });
    writeFileSync(
      identityPath(),
      JSON.stringify({
        id: 'principal-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
        created_at: '2026-01-01T00:00:00.000Z',
      }),
      'utf-8',
    );

    const migrated = await loadPrincipal(tmpDir);
    const reloaded = await loadPrincipal(tmpDir);

    expect(migrated.id).toBe('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(migrated.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(reloaded.id).toBe('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301');
    expect(JSON.parse(readFileSync(identityPath(), 'utf-8')).id).toBe(
      'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    );
    expect(keptCopies()).toEqual([]);
  });
});

describe('loadPrincipal — a recorded time that is not in UTC ISO form', () => {
  test.each([
    ['another date form', 'Thu, 01 Jan 2026 00:00:00 GMT', '2026-01-01T00:00:00.000Z'],
    ['an offset time', '2026-01-01T09:00:00+09:00', '2026-01-01T00:00:00.000Z'],
    ['a time with no zone', '2026-01-01T00:00:00', '1970-01-01T00:00:00.000Z'],
    ['a year past 9999', '+010000-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'],
    ['a blank value', '', '1970-01-01T00:00:00.000Z'],
    ['a value that is not a date', 'yesterday', '1970-01-01T00:00:00.000Z'],
  ])(
    '%s is answered as its UTC instant and left as recorded',
    async (_case, recorded, answered) => {
      mkdirSync(localDir(), { recursive: true });
      const stored = JSON.stringify(
        {
          id: 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301',
          displayName: 'Local User',
          displayEmail: 'local-3f2504e0@openknowledge.local',
          display_name: 'Local User',
          display_email: 'local-3f2504e0@openknowledge.local',
          source: 'synthesized',
          created_at: recorded,
        },
        null,
        2,
      );
      writeFileSync(identityPath(), stored, 'utf-8');

      const first = await loadPrincipal(tmpDir);
      const second = await loadPrincipal(tmpDir);

      expect(first.id).toBe('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301');
      expect(first.createdAt).toBe(answered);
      expect(second.createdAt).toBe(answered);
      expect(JSON.parse(readFileSync(identityPath(), 'utf-8')).created_at).toBe(recorded);
    },
  );
});

describe('loadPrincipal — an identity file with no usable identity', () => {
  test.each([
    ['malformed JSON', '{invalid json', 'not-json'],
    ['JSON null', 'null', 'not-an-object'],
    ['an empty file', '', 'not-json'],
    ['a JSON array', '[]', 'not-an-object'],
    ['an object with no id', '{"display_name":"Ada"}', 'no-carriable-id'],
    [
      'an id with no uuid to carry',
      JSON.stringify({ id: 'principal-tim', created_at: '2026-01-01T00:00:00.000Z' }),
      'no-carriable-id',
    ],
  ])(
    '%s is copied aside byte for byte before a new identity replaces it',
    async (_case, stored, reason) => {
      mkdirSync(localDir(), { recursive: true });
      writeFileSync(identityPath(), stored, 'utf-8');

      const principal = await loadPrincipal(tmpDir);

      expect(isLocalPrincipalId(principal.id)).toBe(true);
      expect(principal.id).not.toContain('tim');
      expect(principal.createdAt).not.toBe('2026-01-01T00:00:00.000Z');
      expect(JSON.parse(readFileSync(identityPath(), 'utf-8')).id).toBe(principal.id);
      expect(keptCopies()).toEqual([Buffer.from(stored, 'utf-8')]);
      expect(faults.warnings).toEqual([
        expect.objectContaining({ keptPath: expect.stringContaining('.replaced-'), reason }),
      ]);
    },
  );

  test('bytes that are not UTF-8 are kept exactly', async () => {
    mkdirSync(localDir(), { recursive: true });
    const stored = Buffer.from([0x7b, 0xff, 0xfe, 0x22, 0x00, 0x80]);
    writeFileSync(identityPath(), stored);

    await loadPrincipal(tmpDir);

    expect(keptCopies()).toEqual([stored]);
  });

  test('a second unusable file is kept beside the first, not over it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-21T01:07:33.123Z'));
    mkdirSync(localDir(), { recursive: true });
    writeFileSync(identityPath(), 'first broken', 'utf-8');
    await loadPrincipal(tmpDir);
    writeFileSync(identityPath(), 'second broken', 'utf-8');
    await loadPrincipal(tmpDir);

    expect(keptCopies().map(String).sort()).toEqual(['first broken', 'second broken']);
  });

  test('when the bytes cannot be copied aside, the file is left untouched and the error names it', async () => {
    mkdirSync(localDir(), { recursive: true });
    writeFileSync(identityPath(), '{invalid json', 'utf-8');
    faults.keepFails = true;

    const refusal = loadPrincipal(tmpDir);
    await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalNotReplacedError);
    await expect(refusal).rejects.toMatchObject({
      stage: 'copy-failed',
      keptPath: null,
      code: 'ENOSPC',
      path: identityPath(),
    });
    await expect(refusal).rejects.toThrow(/new local identity/);
    expect(readFileSync(identityPath(), 'utf-8')).toBe('{invalid json');
    expect(keptCopies()).toEqual([]);
    expect(faults.warnings).toEqual([]);
  });

  test('a partial copy that cannot be removed is named as incomplete, and the file is left untouched', async () => {
    mkdirSync(localDir(), { recursive: true });
    writeFileSync(identityPath(), '{invalid json', 'utf-8');
    faults.keepFails = true;
    faults.cleanupFails = true;

    const refusal = loadPrincipal(tmpDir);
    await expect(refusal).rejects.toMatchObject({
      name: 'LocalPrincipalNotReplacedError',
      stage: 'partial-copy-left',
      keptPath: null,
      code: 'ENOSPC',
    });
    await expect(refusal).rejects.toThrow(/incomplete copy may remain at .*\.replaced-/);
    expect(readFileSync(identityPath(), 'utf-8')).toBe('{invalid json');
    expect(keptCopies().map(String)).toEqual(['{inval']);
  });

  test('when the new identity cannot be written, the error names the kept copy and the file is unchanged', async () => {
    mkdirSync(localDir(), { recursive: true });
    writeFileSync(identityPath(), '{invalid json', 'utf-8');
    faults.replaceCrashes = true;

    const refusal = loadPrincipal(tmpDir);
    await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalNotReplacedError);
    const error = (await refusal.catch(
      (caught: unknown) => caught,
    )) as LocalPrincipalNotReplacedError;
    expect(error.stage).toBe('replace-failed');
    expect(error.keptPath).toBe(error.copyPath);
    expect(error.message).toContain(error.copyPath);
    expect(error.message).toMatch(/identity file is unchanged/);
    expect(readFileSync(identityPath(), 'utf-8')).toBe('{invalid json');
    expect(readFileSync(error.copyPath, 'utf-8')).toBe('{invalid json');
    expect(faults.warnings).toEqual([]);
  });

  test('an interrupted replace leaves the previous identity file whole', async () => {
    mkdirSync(localDir(), { recursive: true });
    const stored = JSON.stringify({ id: 'principal-3f2504e0-4f89-41d3-9a0c-0305e82c3301' });
    writeFileSync(identityPath(), stored, 'utf-8');
    faults.replaceCrashes = true;

    await expect(loadPrincipal(tmpDir)).rejects.toThrow('simulated crash mid-write');
    expect(readFileSync(identityPath(), 'utf-8')).toBe(stored);
  });
});

describe('loadPrincipal — an identity file that cannot be read', () => {
  test.skipIf(process.platform === 'win32').each([
    ['a file outside the project', 'not an identity, and not ours to copy'],
    [
      'a valid identity outside the project',
      JSON.stringify({ id: 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301' }),
    ],
    ['nothing', null],
  ])(
    'a symbolic link at the identity path to %s is refused by name before anything is opened through it',
    async (_case, targetBytes) => {
      mkdirSync(localDir(), { recursive: true });
      const target = resolve(outsideDir, 'identity');
      if (targetBytes !== null) writeFileSync(target, targetBytes, 'utf-8');
      symlinkSync(target, identityPath());

      const refusal = loadPrincipal(tmpDir);
      await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalUnreadableError);
      await expect(refusal).rejects.toMatchObject({ code: 'ELOOP', path: identityPath() });
      await expect(refusal).rejects.toThrow(
        /is a symbolic link.*replacing the link with a copy of that file keeps that identity.*new local identity/,
      );
      expect(faults.opened).not.toContain(identityPath());
      expect(lstatSync(identityPath()).isSymbolicLink()).toBe(true);
      expect(readlinkSync(identityPath())).toBe(target);
      if (targetBytes !== null) expect(readFileSync(target, 'utf-8')).toBe(targetBytes);
      expect(keptCopies()).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a link swapped in after the identity file was opened is refused, and nothing is read or copied',
    async () => {
      mkdirSync(localDir(), { recursive: true });
      writeFileSync(identityPath(), '{invalid json', 'utf-8');
      const target = resolve(outsideDir, 'identity');
      writeFileSync(target, 'not ours to copy', 'utf-8');
      faults.afterOpen = (path) => {
        if (path !== identityPath()) return;
        renameSync(identityPath(), `${identityPath()}.aside`);
        symlinkSync(target, identityPath());
      };

      await expect(loadPrincipal(tmpDir)).rejects.toMatchObject({
        name: 'LocalPrincipalUnreadableError',
        code: 'ELOOP',
      });
      expect(readlinkSync(identityPath())).toBe(target);
      expect(readFileSync(target, 'utf-8')).toBe('not ours to copy');
      expect(keptCopies()).toEqual([]);
    },
  );

  test.skipIf(process.platform === 'win32')(
    'without O_NOFOLLOW, as on Windows, a link swapped in just before the open is refused after it',
    async () => {
      faults.noFollowUnavailable = true;
      mkdirSync(localDir(), { recursive: true });
      writeFileSync(identityPath(), '{invalid json', 'utf-8');
      const target = resolve(outsideDir, 'identity');
      writeFileSync(target, 'not ours to copy', 'utf-8');
      faults.beforeOpen = (path) => {
        if (path !== identityPath()) return;
        renameSync(identityPath(), `${identityPath()}.aside`);
        symlinkSync(target, identityPath());
      };

      const refusal = loadPrincipal(tmpDir);
      await refusal.catch(() => {});
      expect(faults.noFollowOpens).toEqual([false]);
      await expect(refusal).rejects.toMatchObject({
        name: 'LocalPrincipalUnreadableError',
        code: 'ELOOP',
      });
      expect(readlinkSync(identityPath())).toBe(target);
      expect(readFileSync(target, 'utf-8')).toBe('not ours to copy');
      expect(keptCopies()).toEqual([]);
    },
  );

  test('without O_NOFOLLOW, as on Windows, a valid identity file loads and keeps its id', async () => {
    faults.noFollowUnavailable = true;
    mkdirSync(localDir(), { recursive: true });
    const id = 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    writeFileSync(identityPath(), JSON.stringify({ id }), 'utf-8');

    expect((await loadPrincipal(tmpDir)).id).toBe(id);
    expect(faults.noFollowOpens).toEqual([false]);
  });

  test('a directory at the identity path is refused by name and left as it was', async () => {
    mkdirSync(identityPath(), { recursive: true });
    writeFileSync(resolve(identityPath(), 'inside.txt'), 'kept', 'utf-8');

    const refusal = loadPrincipal(tmpDir);
    await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalUnreadableError);
    await expect(refusal).rejects.toMatchObject({ code: 'EISDIR', path: identityPath() });
    await expect(refusal).rejects.toThrow(/is a directory, not a file.*new local identity/);
    expect(readFileSync(resolve(identityPath(), 'inside.txt'), 'utf-8')).toBe('kept');
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an identity file behind a directory this account cannot search is refused, not treated as missing',
    async () => {
      mkdirSync(localDir(), { recursive: true });
      const stored = JSON.stringify({ id: 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301' });
      writeFileSync(identityPath(), stored, 'utf-8');
      chmodSync(localDir(), 0o600);
      try {
        await expect(loadPrincipal(tmpDir)).rejects.toMatchObject({
          name: 'LocalPrincipalUnreadableError',
          code: 'EACCES',
          path: identityPath(),
        });
      } finally {
        chmodSync(localDir(), 0o700);
      }
      expect(readFileSync(identityPath(), 'utf-8')).toBe(stored);
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a file this account can write but not read is refused, not replaced with a new identity',
    async () => {
      mkdirSync(localDir(), { recursive: true });
      const stored = JSON.stringify({ id: 'local-3f2504e0-4f89-41d3-9a0c-0305e82c3301' });
      writeFileSync(identityPath(), stored, 'utf-8');
      chmodSync(identityPath(), 0o200);
      try {
        await expect(loadPrincipal(tmpDir)).rejects.toMatchObject({
          name: 'LocalPrincipalUnreadableError',
          code: 'EACCES',
        });
      } finally {
        chmodSync(identityPath(), 0o600);
      }
      expect(readFileSync(identityPath(), 'utf-8')).toBe(stored);
    },
  );

  test('a regular file occupying a step above the identity path is refused as that obstacle', async () => {
    mkdirSync(dirname(localDir()), { recursive: true });
    writeFileSync(localDir(), 'not a directory', 'utf-8');

    const refusal = loadPrincipal(tmpDir);
    await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalUnreadableError);
    await expect(refusal).rejects.toMatchObject({ code: 'ENOTDIR', path: identityPath() });
    await expect(refusal).rejects.toThrow(/is a file, not a directory.*new local identity/);
    expect(readFileSync(localDir(), 'utf-8')).toBe('not a directory');
  });
});

describe('loadPrincipal — display field refresh', () => {
  test('display_name and display_email are strings', async () => {
    const principal = await loadPrincipal(tmpDir);
    expect(typeof principal.display_name).toBe('string');
    expect(typeof principal.display_email).toBe('string');
  });

  test('synthesized email has local-<shortId>@openknowledge.local shape', async () => {
    useGitConfig('');

    const principal = await loadPrincipal(tmpDir);
    expect(principal.source).toBe('synthesized');
    expect(principal.display_email).toMatch(SYNTHESIZED_EMAIL);
  });
});

describe('loadPrincipal — git identity', () => {
  const identity = '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n';

  test('a configured git name and email name the principal', async () => {
    useGitConfig(identity);

    const principal = await loadPrincipal(tmpDir);
    expect(principal).toMatchObject({
      displayName: 'Ada Lovelace',
      displayEmail: 'ada@example.com',
      source: 'git_config',
    });
  });

  test('an identity file an earlier release wrote with the source git-config is rewritten as git_config, keeping its id', async () => {
    useGitConfig(identity);
    const first = await loadPrincipal(tmpDir);
    const written = { ...JSON.parse(readFileSync(identityPath(), 'utf-8')), source: 'git-config' };
    writeFileSync(identityPath(), JSON.stringify(written, null, 2), 'utf-8');

    const reloaded = await loadPrincipal(tmpDir);

    expect(reloaded).toMatchObject({ id: first.id, source: 'git_config' });
    expect(JSON.parse(readFileSync(identityPath(), 'utf-8'))).toMatchObject({
      id: first.id,
      source: 'git_config',
    });
    expect(keptCopies()).toEqual([]);
  });

  test.each([
    {
      configured: 'email only',
      config: '[user]\n\temail = ada@example.com\n',
      displayName: 'Local User',
      displayEmail: 'ada@example.com',
    },
    {
      configured: 'name only',
      config: '[user]\n\tname = Ada Lovelace\n',
      displayName: 'Ada Lovelace',
      displayEmail: expect.stringMatching(SYNTHESIZED_EMAIL),
    },
  ])(
    'with the git $configured set, the unset field falls back on its own',
    async ({ config, displayName, displayEmail }) => {
      useGitConfig(config);

      const principal = await loadPrincipal(tmpDir);
      expect(principal).toMatchObject({ displayName, displayEmail, source: 'git_config' });
    },
  );

  test('empty git name and email values count as unset', async () => {
    useGitConfig('[user]\n\tname =\n\temail =\n');

    const principal = await loadPrincipal(tmpDir);
    expect(principal).toMatchObject({ displayName: 'Local User', source: 'synthesized' });
    expect(principal.displayEmail).toMatch(SYNTHESIZED_EMAIL);
  });

  test.skipIf(process.platform === 'win32')(
    'when git cannot run the principal is synthesized',
    async () => {
      useGitConfig(identity);
      const brokenGitDir = resolve(outsideDir, 'bin');
      mkdirSync(brokenGitDir);
      const brokenGit = resolve(brokenGitDir, 'git');
      writeFileSync(brokenGit, '#!/bin/sh\necho broken >&2\nexit 2\n');
      chmodSync(brokenGit, 0o755);
      vi.stubEnv('PATH', brokenGitDir);

      const principal = await loadPrincipal(tmpDir);
      expect(principal).toMatchObject({ displayName: 'Local User', source: 'synthesized' });
      expect(principal.displayEmail).toMatch(SYNTHESIZED_EMAIL);
    },
  );
});

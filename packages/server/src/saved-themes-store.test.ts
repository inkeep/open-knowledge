import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE16_SLOTS } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { scannedThemes } from './saved-themes-store.test-helper.ts';
import {
  lookupSavedTheme,
  SAVED_THEME_DIRECTORY_ENTRY_CAP,
  SAVED_THEME_FILE_BYTE_LIMIT,
  type SavedThemeEntry,
  savedThemesDir,
  scanSavedThemes,
} from './saved-themes-store.ts';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, opendirSync: vi.fn(actual.opendirSync), openSync: vi.fn(actual.openSync) };
});

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-saved-themes-home-'));
});

afterEach(() => {
  vi.mocked(opendirSync).mockReset();
  vi.mocked(openSync).mockReset();
  rmSync(home, { recursive: true, force: true });
});

function validSchemeYaml(name: string): string {
  const palette = BASE16_SLOTS.map((slot, i) => {
    const byte = (i * 16).toString(16).padStart(2, '0');
    return `  ${slot}: "#${byte}${byte}${byte}"`;
  }).join('\n');
  return `name: "${name}"\nvariant: "dark"\npalette:\n${palette}\n`;
}

function seedStore(files: Record<string, string>): string {
  const dir = savedThemesDir(home);
  mkdirSync(dir, { recursive: true });
  for (const [filename, content] of Object.entries(files)) {
    writeFileSync(join(dir, filename), content);
  }
  return dir;
}

function byId(entries: SavedThemeEntry[]): Map<string | undefined, SavedThemeEntry> {
  return new Map(entries.map((e) => [e.ok ? e.id : e.filename, e]));
}

describe('savedThemesDir', () => {
  test('resolves the store under <home>/.openknowledge/themes', () => {
    expect(savedThemesDir(home)).toBe(join(home, '.openknowledge', 'themes'));
  });

  test('resolves Beta themes under <home>/.openknowledge-beta/themes', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'beta');
    try {
      expect(savedThemesDir(home)).toBe(join(home, '.openknowledge-beta', 'themes'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('scanSavedThemes', () => {
  test('lists one entry per scheme file, id = prefix + filename stem', () => {
    seedStore({ 'midnight.yaml': validSchemeYaml('Midnight') });

    const result = scannedThemes({ homedirOverride: home });

    expect(result.nextAfter).toBeUndefined();
    expect(result.entries).toHaveLength(1);
    const [entry] = result.entries;
    expect(entry).toMatchObject({
      ok: true,
      id: 'saved-midnight',
      filename: 'midnight.yaml',
    });
    if (entry?.ok) {
      expect(entry.scheme.name).toBe('Midnight');
      expect(entry.scheme.variant).toBe('dark');
      expect(Object.keys(entry.scheme.palette)).toHaveLength(16);
    }
  });

  test('a missing store folder reads as empty and is never created', () => {
    const result = scannedThemes({ homedirOverride: home });

    expect(result).toEqual({ state: 'scanned', entries: [], nextAfter: undefined });
    expect(existsSync(savedThemesDir(home))).toBe(false);
  });

  test('an existing but empty store reads as empty', () => {
    seedStore({});
    expect(scanSavedThemes({ homedirOverride: home })).toEqual({
      state: 'scanned',
      entries: [],
      nextAfter: undefined,
    });
  });

  test('one malformed file never fails enumeration; it is listed with a code', () => {
    seedStore({
      'good.yaml': validSchemeYaml('Good'),
      'broken.yaml': 'name: "Broken"\npalette:\n  base00: "#000000"\n',
    });

    const entries = byId(scannedThemes({ homedirOverride: home }).entries);

    expect(entries.get('saved-good')).toMatchObject({ ok: true });
    expect(entries.get('broken.yaml')).toEqual({
      ok: false,
      filename: 'broken.yaml',
      id: 'saved-broken',
      code: 'missing-slots',
    });
  });

  test('lists a U+0085-only name as a not-a-scheme warning', () => {
    seedStore({ 'blank-name.yaml': validSchemeYaml('\\u0085') });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      {
        ok: false,
        filename: 'blank-name.yaml',
        id: 'saved-blank-name',
        code: 'not-a-scheme',
      },
    ]);
  });

  test('a non-hex value is reported per-entry rather than dropped', () => {
    const badHex = validSchemeYaml('BadHex').replace('#000000', '#zzzzzz');
    seedStore({ 'badhex.yaml': badHex });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      { ok: false, filename: 'badhex.yaml', id: 'saved-badhex', code: 'bad-hex' },
    ]);
  });

  test('skips a name that overflows the id budget, since no theme ID names it', () => {
    const filename = `${'a'.repeat(27)}.yaml`;
    seedStore({ [filename]: validSchemeYaml('TooLong') });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([]);
  });

  test('skips a name outside the grammar, since no theme ID names it', () => {
    seedStore({ 'My Theme.yaml': validSchemeYaml('My Theme') });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([]);
  });

  test('keeps an uppercase stem out of the list and distinct from its lowercase identity', () => {
    const dir = seedStore({ 'Ocean.yaml': validSchemeYaml('Uppercase stem') });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([]);

    if (existsSync(join(dir, 'ocean.yaml'))) return;

    writeFileSync(join(dir, 'ocean.yaml'), validSchemeYaml('Lowercase stem'));
    const entries = scannedThemes({ homedirOverride: home }).entries;
    expect(entries).toHaveLength(1);
    expect(entries).toContainEqual(
      expect.objectContaining({
        ok: true,
        id: 'saved-ocean',
        filename: 'ocean.yaml',
        scheme: expect.objectContaining({ name: 'Lowercase stem' }),
      }),
    );
  });

  test('non-scheme files and hidden files are skipped, not listed as errors', () => {
    seedStore({
      'real.yaml': validSchemeYaml('Real'),
      'notes.txt': 'not a theme',
      '.DS_Store': '\0\0',
      '.hidden.yaml': validSchemeYaml('Hidden'),
    });

    const result = scannedThemes({ homedirOverride: home });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ ok: true, id: 'saved-real' });
  });

  test('lists a symlinked scheme as unsafe without reading its target', () => {
    const dir = seedStore({ target: validSchemeYaml('Target') });
    symlinkSync(join(dir, 'target'), join(dir, 'linked.yaml'));

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      { ok: false, filename: 'linked.yaml', id: 'saved-linked', code: 'symlink' },
    ]);
  });

  test('lists a non-regular scheme path as an unsupported file type', () => {
    const dir = seedStore({});
    mkdirSync(join(dir, 'folder.yaml'));

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      {
        ok: false,
        filename: 'folder.yaml',
        id: 'saved-folder',
        code: 'not-regular-file',
      },
    ]);
  });

  test('lists an oversized scheme without reading or parsing it', () => {
    seedStore({ 'huge.yaml': 'x'.repeat(SAVED_THEME_FILE_BYTE_LIMIT + 1) });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      { ok: false, filename: 'huge.yaml', id: 'saved-huge', code: 'file-too-large' },
    ]);
  });

  test('accepts the .yml extension as well as .yaml', () => {
    seedStore({ 'terse.yml': validSchemeYaml('Terse') });
    expect(scannedThemes({ homedirOverride: home }).entries).toMatchObject([
      { ok: true, id: 'saved-terse' },
    ]);
  });

  test('lists a case-variant YAML extension as an unsupported warning', () => {
    seedStore({ 'upper.YAML': validSchemeYaml('Upper') });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      {
        ok: false,
        filename: 'upper.YAML',
        id: 'saved-upper',
        code: 'unsupported-extension-case',
      },
    ]);
  });

  test('lists duplicate filename stems as one conflict warning', () => {
    seedStore({
      'conflict.yaml': validSchemeYaml('YAML'),
      'conflict.yml': validSchemeYaml('YML'),
    });

    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      {
        ok: false,
        filename: 'conflict.yaml',
        id: 'saved-conflict',
        code: 'duplicate-identity',
        conflictingFilenames: ['conflict.yaml', 'conflict.yml'],
      },
    ]);
  });

  test('pages through the themes in ID order, each page starting after the ID it is given', () => {
    const dir = seedStore({
      'c.yaml': validSchemeYaml('C'),
      'a.yaml': validSchemeYaml('A'),
      'a-b.yaml': validSchemeYaml('A B'),
      'b.yaml': validSchemeYaml('B'),
    });

    const first = scannedThemes({ root: dir, limit: 2 });
    expect(first.entries.map((e) => e.id)).toEqual(['saved-a', 'saved-a-b']);
    expect(first.nextAfter).toBe('saved-a-b');
    const second = scannedThemes({ root: dir, after: first.nextAfter, limit: 2 });
    expect(second.entries.map((e) => e.id)).toEqual(['saved-b', 'saved-c']);
    expect(second.nextAfter).toBeUndefined();
  });

  test('reads the files of only the page it answers', () => {
    const dir = seedStore({
      'a.yaml': validSchemeYaml('A'),
      'b.yaml': validSchemeYaml('B'),
      'c.yaml': validSchemeYaml('C'),
    });
    vi.mocked(openSync).mockClear();

    scannedThemes({ root: dir, after: 'saved-a', limit: 1 });

    expect(vi.mocked(openSync).mock.calls.map(([path]) => String(path))).toEqual([
      join(dir, 'b.yaml'),
    ]);
  });

  test('refuses to list a folder holding more entries than one scan reads', () => {
    const dir = seedStore({
      'a.yaml': validSchemeYaml('A'),
      'b.yaml': validSchemeYaml('B'),
      'c.yaml': validSchemeYaml('C'),
    });

    expect(scanSavedThemes({ root: dir, observationCap: 2 })).toEqual({ state: 'unsearchable' });
  });

  test('scanning writes nothing back to the store', () => {
    const dir = seedStore({ 'only.yaml': validSchemeYaml('Only') });
    scanSavedThemes({ homedirOverride: home });
    expect(readdirSync(dir).sort()).toEqual(['only.yaml']);
  });
});

describe('lookupSavedTheme', () => {
  test('finds a theme by ID however many themes sort before it', () => {
    const files: Record<string, string> = {};
    const count = 120;
    for (let index = 0; index <= count; index += 1) {
      files[`theme-${String(index).padStart(4, '0')}.yaml`] = validSchemeYaml(`Theme ${index}`);
    }
    seedStore(files);
    const last = `saved-theme-${String(count).padStart(4, '0')}`;
    expect(
      scannedThemes({ homedirOverride: home, limit: 100 }).entries.some((e) => e.id === last),
    ).toBe(false);
    expect(lookupSavedTheme(last, { homedirOverride: home })).toMatchObject({
      state: 'found',
      entry: { ok: true, id: last },
    });
  });

  test('answers missing for an absent theme, an absent folder and an ID outside the grammar', () => {
    expect(lookupSavedTheme('saved-ocean', { homedirOverride: home })).toEqual({
      state: 'missing',
    });
    seedStore({ 'reef.yaml': validSchemeYaml('Reef') });
    expect(lookupSavedTheme('saved-ocean', { homedirOverride: home })).toEqual({
      state: 'missing',
    });
    expect(lookupSavedTheme('dracula', { homedirOverride: home })).toEqual({ state: 'missing' });
  });

  test('reports a stem two files claim as a duplicate, like the list', () => {
    seedStore({ 'kelp.yaml': validSchemeYaml('Kelp'), 'kelp.yml': validSchemeYaml('Kelp') });
    expect(lookupSavedTheme('saved-kelp', { homedirOverride: home })).toEqual({
      state: 'found',
      entry: {
        ok: false,
        filename: 'kelp.yaml',
        id: 'saved-kelp',
        code: 'duplicate-identity',
        conflictingFilenames: ['kelp.yaml', 'kelp.yml'],
      },
    });
  });

  test('refuses to answer missing when the folder holds more entries than it reads', () => {
    const files: Record<string, string> = {};
    for (let index = 0; index <= SAVED_THEME_DIRECTORY_ENTRY_CAP; index += 1) {
      files[`note-${index}.txt`] = '';
    }
    seedStore(files);
    expect(lookupSavedTheme('saved-ocean', { homedirOverride: home })).toEqual({
      state: 'unsearchable',
    });
  });
});

describe('error codes the store reports', () => {
  test('carry only bounded errno codes, from the folder and from a theme file', () => {
    seedStore({ 'ocean.yaml': validSchemeYaml('Ocean') });
    const unbounded = Object.assign(new Error('refused'), { code: 'NOT AN ERRNO <b>' });
    vi.mocked(opendirSync)
      .mockImplementationOnce(() => {
        throw unbounded;
      })
      .mockImplementationOnce(() => {
        throw unbounded;
      });
    expect(scanSavedThemes({ homedirOverride: home })).toEqual({
      state: 'unreadable',
      code: undefined,
    });
    expect(lookupSavedTheme('saved-ocean', { homedirOverride: home })).toEqual({
      state: 'unreadable',
      code: undefined,
    });
    vi.mocked(openSync)
      .mockImplementationOnce(() => {
        throw unbounded;
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
    expect(scannedThemes({ homedirOverride: home }).entries).toEqual([
      { ok: false, filename: 'ocean.yaml', id: 'saved-ocean', code: 'read-failed' },
    ]);
    expect(lookupSavedTheme('saved-ocean', { homedirOverride: home })).toEqual({
      state: 'found',
      entry: {
        ok: false,
        filename: 'ocean.yaml',
        id: 'saved-ocean',
        code: 'read-failed',
        errno: 'EACCES',
      },
    });
  });
});

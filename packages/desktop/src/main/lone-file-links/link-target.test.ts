import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LoneFileLinkKind } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { openAssetSafely } from '../asset-allowlist.ts';
import { resolveLoneFileLinkTarget } from './link-target.ts';

interface PathRules {
  readonly platform: NodeJS.Platform;
  readonly trips: string;
  readonly sep: string;
}

const PATH_RULES: readonly PathRules[] = [
  { platform: 'darwin', trips: '/Users/ana/trips', sep: '/' },
  { platform: 'win32', trips: 'C:\\Users\\ana\\trips', sep: '\\' },
];

interface RigOptions {
  readonly caseInsensitive?: boolean;
}

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

function folderRig(
  rules: PathRules,
  files: readonly string[],
  folders: readonly string[] = [],
  options: RigOptions = {},
) {
  const inTrips = (...segments: string[]) => [rules.trips, ...segments].join(rules.sep);
  const noteFolder = inTrips('notes');
  const keyOf = (path: string) => (options.caseInsensitive ? path.toLowerCase() : path);
  const entries = new Map<string, { readonly path: string; readonly kind: 'file' | 'other' }>([
    ...files.map((rel) => {
      const path = inTrips(...rel.split('/'));
      return [keyOf(path), { path, kind: 'file' as const }] as const;
    }),
    ...folders.map((rel) => {
      const path = inTrips(...rel.split('/'));
      return [keyOf(path), { path, kind: 'other' as const }] as const;
    }),
  ]);
  const statKind = vi.fn((path: string) => entries.get(keyOf(path))?.kind ?? ('missing' as const));
  const listFolder = vi.fn((folder: string) =>
    [...entries.values()]
      .map((entry) => entry.path)
      .filter((path) => keyOf(path.slice(0, path.lastIndexOf(rules.sep))) === keyOf(folder))
      .map((path) => path.slice(path.lastIndexOf(rules.sep) + 1)),
  );
  const spellingOnDisk = (path: string) => {
    const entry = entries.get(keyOf(path));
    if (entry === undefined) throw enoent(path);
    return entry.path;
  };
  const deps = { noteFolder, platform: rules.platform, statKind, listFolder, spellingOnDisk };

  async function follow(text: string, kind: LoneFileLinkKind) {
    const handedToOs: string[] = [];
    const target = resolveLoneFileLinkTarget({ text, kind }, deps);
    const opened =
      target.kind === 'other-file'
        ? await openAssetSafely(
            {
              projectPath: noteFolder,
              platform: rules.platform,
              statKind,
              resolveCanonical: spellingOnDisk,
              openPath: async (canonical) => {
                handedToOs.push(canonical);
                return '';
              },
            },
            target.relativePath,
            { folderContainment: 'lifted-for-single-file' },
          )
        : null;
    return { target, opened, handedToOs };
  }

  return { inTrips, statKind, listFolder, deps, follow };
}

const REFUSED_LINK_TEXTS: readonly string[] = [
  'file:///Users/ana/x.md',
  'https://example.com/a.md',
  '/etc/hosts.md',
  'C:\\notes\\x.md',
  'C:/x.pdf',
  'C:x.md',
  '\\\\server\\share\\x.pdf',
  '//server/share/x.pdf',
  '\\\\?\\C:\\x.md',
  '\\\\.\\x',
  'notes.txt:evil.exe',
  'evil.exe.',
];

const REFUSED_ONCE_DECODED: readonly string[] = [
  '%2Fetc%2Fhosts.md',
  'C%3A%5Cnotes%5Cx.md',
  '%5C%5Cserver%5Cshare%5Cx.pdf',
  'file%3A%2F%2F%2Fx.md',
  'evil.exe%20',
  'evil%20',
  'sub%00/x.pdf',
];

describe.each(PATH_RULES)('under $platform path rules', (rules) => {
  test('a markdown link to a sibling note resolves to that note beside the open one', () => {
    const rig = folderRig(rules, ['notes/trip-notes.md', 'notes/packing-list.md']);

    expect(
      resolveLoneFileLinkTarget({ text: 'packing-list.md', kind: 'markdown' }, rig.deps),
    ).toEqual({ kind: 'markdown-file', path: rig.inTrips('notes', 'packing-list.md') });
  });

  test.each(REFUSED_LINK_TEXTS)('refuses %j as blocked without touching the filesystem', (text) => {
    const rig = folderRig(rules, ['notes/x.md', 'notes/x.pdf', 'notes/evil.exe']);

    for (const kind of ['markdown', 'wiki'] as const) {
      expect(resolveLoneFileLinkTarget({ text, kind }, rig.deps)).toMatchObject({
        kind: 'blocked',
      });
    }
    expect(rig.statKind).not.toHaveBeenCalled();
    expect(rig.listFolder).not.toHaveBeenCalled();
  });

  test.each(REFUSED_ONCE_DECODED)(
    'refuses the markdown link %j as blocked once decoded, without touching the filesystem',
    (text) => {
      const rig = folderRig(rules, ['notes/x.md', 'notes/x.pdf', 'notes/evil.exe']);

      expect(resolveLoneFileLinkTarget({ text, kind: 'markdown' }, rig.deps)).toMatchObject({
        kind: 'blocked',
      });
      expect(rig.statKind).not.toHaveBeenCalled();
      expect(rig.listFolder).not.toHaveBeenCalled();
    },
  );

  test.each(REFUSED_ONCE_DECODED)(
    'reads the wiki link %j as a page name beside the note, never decoded into another path',
    (text) => {
      const rig = folderRig(rules, ['notes/x.md', 'notes/x.pdf', 'notes/evil.exe']);
      const besideTheNote = rig.inTrips('notes') + rules.sep;

      expect(resolveLoneFileLinkTarget({ text, kind: 'wiki' }, rig.deps)).toEqual({
        kind: 'not-found',
      });
      expect(rig.statKind).toHaveBeenCalled();
      for (const [path] of rig.statKind.mock.calls) {
        expect(path.startsWith(besideTheNote)).toBe(true);
      }
    },
  );

  test('a wiki link keeps a ? or a % as part of the page name it names', () => {
    const rig = folderRig(rules, [
      'notes/trip-notes.md',
      'notes/Why.md',
      'notes/Why? Because.md',
      'notes/100%25 done.md',
    ]);

    expect(resolveLoneFileLinkTarget({ text: 'Why? Because', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips('notes', 'Why? Because.md'),
    });
    expect(resolveLoneFileLinkTarget({ text: '100%25 done', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips('notes', '100%25 done.md'),
    });
  });

  test.each([
    ['packing-list.md', ['notes', 'packing-list.md']],
    ['sub/note.md', ['notes', 'sub', 'note.md']],
    ['../budget.md', ['budget.md']],
    ['../archive/last-year.md', ['archive', 'last-year.md']],
    ['packing-list.md#what-to-bring', ['notes', 'packing-list.md']],
    ['packing-list.md#step:2', ['notes', 'packing-list.md']],
    ['packing-list.md?view=raw', ['notes', 'packing-list.md']],
    ['My%20Plan.md', ['notes', 'My Plan.md']],
    ['100%.md', ['notes', '100%.md']],
    ['drafts.mdx', ['notes', 'drafts.mdx']],
    ['Notes.MD', ['notes', 'Notes.MD']],
    ['Plan.MDX', ['notes', 'Plan.MDX']],
  ])('a markdown link to %j opens the existing note it names', (text, expected) => {
    const rig = folderRig(rules, [
      'notes/trip-notes.md',
      'notes/packing-list.md',
      'notes/sub/note.md',
      'budget.md',
      'archive/last-year.md',
      'notes/My Plan.md',
      'notes/100%.md',
      'notes/drafts.mdx',
      'notes/Notes.MD',
      'notes/Plan.MDX',
    ]);

    expect(resolveLoneFileLinkTarget({ text, kind: 'markdown' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips(...expected),
    });
  });

  test.each([
    ['photo.jpg', 'photo.jpg'],
    ['../cover.png', '../cover.png'],
    ['photo.jpg#p2', 'photo.jpg'],
    ['../docs/My%20Plan.pdf', '../docs/My Plan.pdf'],
    ['setup.command', 'setup.command'],
    ['archive.2026', 'archive.2026'],
  ])(
    'a markdown link to %j leaves the open to the safe-open function as the relative path %j',
    (text, relativePath) => {
      const rig = folderRig(rules, [
        'notes/photo.jpg',
        'cover.png',
        'docs/My Plan.pdf',
        'notes/setup.command',
        'notes/archive.2026',
      ]);

      expect(resolveLoneFileLinkTarget({ text, kind: 'markdown' }, rig.deps)).toEqual({
        kind: 'other-file',
        relativePath,
      });
    },
  );

  test.each(['sibling.md', 'sibling.mdx'])(
    'an extensionless markdown link opens the only matching note %s',
    (name) => {
      const rig = folderRig(rules, [`notes/${name}`]);
      expect(resolveLoneFileLinkTarget({ text: 'sibling', kind: 'markdown' }, rig.deps)).toEqual({
        kind: 'markdown-file',
        path: rig.inTrips('notes', name),
      });
    },
  );

  test('a markdown link with a missing or ambiguous target stays unresolved', () => {
    const rig = folderRig(rules, ['notes/sibling.md', 'notes/sibling.mdx', 'notes/trip.mdx']);
    for (const text of ['deleted.md', 'Notes.MD', 'setup', 'trip.md']) {
      expect(resolveLoneFileLinkTarget({ text, kind: 'markdown' }, rig.deps)).toEqual({
        kind: 'not-found',
      });
    }
    expect(resolveLoneFileLinkTarget({ text: 'sibling', kind: 'markdown' }, rig.deps)).toEqual({
      kind: 'ambiguous',
    });
    expect(rig.statKind).toHaveBeenCalledWith(rig.inTrips('notes', 'sibling'));
  });

  test.each([
    { text: 'setup', kind: 'markdown', files: ['notes/setup'], refused: 'extension-blocked' },
    { text: 'setup', kind: 'wiki', files: ['notes/setup'], refused: 'extension-blocked' },
    { text: 'LICENSE', kind: 'markdown', files: ['notes/LICENSE'], refused: 'extension-blocked' },
    { text: '.env', kind: 'markdown', files: ['notes/.env'], refused: 'extension-blocked' },
    {
      text: '../tools/setup',
      kind: 'markdown',
      files: ['tools/setup'],
      refused: 'extension-blocked',
    },
    { text: 'docs', kind: 'markdown', folders: ['notes/docs'], refused: 'not-a-file' },
    { text: 'docs', kind: 'wiki', folders: ['notes/docs'], refused: 'not-a-file' },
  ] as const)(
    'an extensionless $kind link to $text, which exists without a Markdown extension, is refused rather than missing',
    async ({ text, kind, refused, ...existing }) => {
      const files = 'files' in existing ? existing.files : [];
      const folders = 'folders' in existing ? existing.folders : [];
      const rig = folderRig(rules, ['notes/trip-notes.md', ...files], folders);

      const { opened, handedToOs } = await rig.follow(text, kind);

      expect(opened).toEqual({ ok: false, reason: refused });
      expect(handedToOs).toEqual([]);
    },
  );

  test('an extensionless link names the file of its exact name even when a .md note of that stem sits beside it', () => {
    const rig = folderRig(rules, ['notes/setup', 'notes/setup.md']);

    for (const kind of ['markdown', 'wiki'] as const) {
      expect(resolveLoneFileLinkTarget({ text: 'setup', kind }, rig.deps)).toEqual({
        kind: 'other-file',
        relativePath: 'setup',
      });
    }
  });

  test('a markdown link gets no slug fallback', () => {
    const rig = folderRig(rules, ['notes/Packing List.md']);

    expect(
      resolveLoneFileLinkTarget({ text: 'packing-list.md', kind: 'markdown' }, rig.deps),
    ).toEqual({ kind: 'not-found' });
  });

  test('a link naming a folder is blocked, whether it ends in a slash or its .md name is a folder', () => {
    const rig = folderRig(rules, [], ['notes/sub', 'notes/plans.md']);

    for (const text of ['sub/', '../', '.', '..', 'plans.md']) {
      expect(resolveLoneFileLinkTarget({ text, kind: 'markdown' }, rig.deps)).toEqual({
        kind: 'blocked',
        reason: 'folder',
      });
    }
    expect(rig.statKind).not.toHaveBeenCalledWith(rig.inTrips('notes', 'sub.md'));
  });

  test.each([
    ['Packing List', ['notes', 'Packing List.md']],
    ['packing-list', ['notes', 'Packing List.md']],
    ['Packing List#Gear', ['notes', 'Packing List.md']],
    ['Packing List#Gear:2', ['notes', 'Packing List.md']],
    ['drafts/day-one', ['notes', 'drafts', 'day-one.md']],
    ['drafts/Day One', ['notes', 'drafts', 'day-one.md']],
    ['../parent', ['parent.md']],
    ['2026.11.17', ['notes', '2026.11.17.md']],
  ])('a wiki link [[%s]] opens the note it names beside the open one', (text, expected) => {
    const rig = folderRig(rules, [
      'notes/trip-notes.md',
      'notes/Packing List.md',
      'notes/drafts/day-one.md',
      'parent.md',
      'notes/2026.11.17.md',
    ]);

    expect(resolveLoneFileLinkTarget({ text, kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips(...expected),
    });
  });

  test('a wiki link prefers a file with its exact dotted name over the slug match', () => {
    const rig = folderRig(rules, ['notes/2026.11.17', 'notes/2026.11.17.md']);

    expect(resolveLoneFileLinkTarget({ text: '2026.11.17', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'other-file',
      relativePath: '2026.11.17',
    });
  });

  test.each(['Wide.png?v=2', 'Wide.png ?v=2', 'Wide.png #x'])(
    'a wiki link to an attachment written %s drops its ?query or #anchor, as a brain window does',
    (text) => {
      const rig = folderRig(rules, ['notes/Wide.png']);

      expect(resolveLoneFileLinkTarget({ text, kind: 'wiki' }, rig.deps)).toEqual({
        kind: 'other-file',
        relativePath: 'Wide.png',
      });
    },
  );

  test('a wiki link with an extension of its own names that file', () => {
    const rig = folderRig(rules, ['notes/beach.png']);

    expect(resolveLoneFileLinkTarget({ text: 'beach.png', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'other-file',
      relativePath: 'beach.png',
    });
  });

  test('a wiki link whose slug matches two notes opens the one a brain resolves it to, and one that matches none is not found', () => {
    const rig = folderRig(rules, ['notes/Packing List.md', 'notes/packing_list.md']);

    expect(resolveLoneFileLinkTarget({ text: 'packing-list', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips('notes', 'Packing List.md'),
    });
    expect(resolveLoneFileLinkTarget({ text: 'itinerary', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'not-found',
    });
    expect(resolveLoneFileLinkTarget({ text: 'missing/day', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'not-found',
    });
  });

  test('the slug fallback finds a note whose extension is upper case', () => {
    const rig = folderRig(rules, ['notes/Packing List.MD']);

    expect(resolveLoneFileLinkTarget({ text: 'packing-list', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'markdown-file',
      path: rig.inTrips('notes', 'Packing List.MD'),
    });
  });

  test.each([
    { text: 'packing list', kind: 'wiki', expected: ['notes', 'Packing List.md'] },
    { text: 'Weather.md', kind: 'markdown', expected: ['notes', 'weather.md'] },
    { text: 'Days/day-one', kind: 'wiki', expected: ['notes', 'days', 'day-one.md'] },
    { text: 'Days/Day One', kind: 'wiki', expected: ['notes', 'days', 'day-one.md'] },
    { text: '../ARCHIVE/Last-Year.md', kind: 'markdown', expected: ['archive', 'last-year.md'] },
  ] as const)(
    'on a folder that ignores letter case, the $kind link $text names the note as it is spelled on disk',
    ({ text, kind, expected }) => {
      const rig = folderRig(
        rules,
        [
          'notes/Packing List.md',
          'notes/weather.md',
          'notes/days/day-one.md',
          'archive/last-year.md',
        ],
        [],
        { caseInsensitive: true },
      );

      expect(resolveLoneFileLinkTarget({ text, kind }, rig.deps)).toEqual({
        kind: 'markdown-file',
        path: rig.inTrips(...expected),
      });
    },
  );

  test('the slug fallback only considers Markdown files that are regular files', () => {
    const rig = folderRig(rules, ['notes/packing list.pdf'], ['notes/Packing List.md']);

    expect(resolveLoneFileLinkTarget({ text: 'packing-list', kind: 'wiki' }, rig.deps)).toEqual({
      kind: 'not-found',
    });
  });
});

function temporaryFoldersIgnoreCase(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ok-lone-file-case-'));
  try {
    writeFileSync(join(probe, 'Case-Probe'), '');
    return existsSync(join(probe, 'CASE-PROBE'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const TEMPORARY_FOLDERS_IGNORE_CASE = temporaryFoldersIgnoreCase();
const PERMISSIONS_BIND_THIS_PROCESS = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('against the real filesystem, opened through the safe-open function', () => {
  let root: string;
  let noteFolder: string;
  const lockedFolders: string[] = [];

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-lone-file-link-')));
    noteFolder = join(root, 'notes');
    mkdirSync(noteFolder);
    writeFileSync(join(noteFolder, 'trip-notes.md'), '# Trip\n');
    writeFileSync(join(noteFolder, 'Packing List.md'), '# Packing\n');
    writeFileSync(join(noteFolder, 'setup.command'), '#!/bin/sh\n');
    writeFileSync(join(root, 'cover.png'), 'png');
  });

  afterEach(() => {
    for (const folder of lockedFolders.splice(0)) chmodSync(folder, 0o755);
    rmSync(root, { recursive: true, force: true });
  });

  async function followLink(text: string, kind: LoneFileLinkKind) {
    const openPath = vi.fn(async (_canonical: string) => '');
    const target = resolveLoneFileLinkTarget(
      { text, kind },
      { noteFolder, platform: process.platform },
    );
    const opened =
      target.kind === 'other-file'
        ? await openAssetSafely(
            { projectPath: noteFolder, platform: process.platform, openPath },
            target.relativePath,
            { folderContainment: 'lifted-for-single-file' },
          )
        : null;
    return { target, opened, openPath };
  }

  test('a link to an image above the note folder opens that file in its default app', async () => {
    const { opened, openPath } = await followLink('../cover.png', 'markdown');

    expect(opened).toEqual({ ok: true });
    expect(openPath).toHaveBeenCalledTimes(1);
    expect(openPath).toHaveBeenCalledWith(join(root, 'cover.png'));
  });

  test('a wiki link finds the note by its exact name and by its slug', async () => {
    for (const text of ['Packing List', 'packing-list']) {
      const { target, openPath } = await followLink(text, 'wiki');

      expect(target).toEqual({ kind: 'markdown-file', path: join(noteFolder, 'Packing List.md') });
      expect(openPath).not.toHaveBeenCalled();
    }
  });

  test('a blocklisted or missing file next to the note opens nothing', async () => {
    const blocked = await followLink('setup.command', 'markdown');
    const missing = await followLink('missing.pdf', 'markdown');

    expect(blocked.opened).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(missing.target).toEqual({ kind: 'not-found' });
    expect(blocked.openPath).not.toHaveBeenCalled();
    expect(missing.openPath).not.toHaveBeenCalled();
  });

  test('a link into a folder that does not exist is not found', async () => {
    expect(() => readdirSync(join(noteFolder, 'drafts'))).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );

    for (const [text, kind] of [
      ['drafts/day-one', 'wiki'],
      ['drafts/day-one.md', 'markdown'],
      ['drafts/plan.pdf', 'markdown'],
    ] as const) {
      const { target, openPath } = await followLink(text, kind);

      expect(target).toEqual({ kind: 'not-found' });
      expect(openPath).not.toHaveBeenCalled();
    }
  });

  test.skipIf(process.platform === 'win32')(
    'a link that runs through a file as if it were a folder is not found',
    async () => {
      expect(() => statSync(join(noteFolder, 'trip-notes.md', 'x.md'))).toThrow(
        expect.objectContaining({ code: 'ENOTDIR' }),
      );

      for (const [text, kind] of [
        ['trip-notes.md/x', 'wiki'],
        ['trip-notes.md/x.md', 'markdown'],
        ['trip-notes.md/x.pdf', 'markdown'],
      ] as const) {
        const { target, openPath } = await followLink(text, kind);

        expect(target).toEqual({ kind: 'not-found' });
        expect(openPath).not.toHaveBeenCalled();
      }
    },
  );

  test.skipIf(!PERMISSIONS_BIND_THIS_PROCESS)(
    'a link into a folder this computer will not let it look in is reported as unreadable, not as missing',
    async () => {
      const locked = join(noteFolder, 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'plan.md'), '# Plan\n');
      writeFileSync(join(locked, 'plan.pdf'), 'pdf');
      lockedFolders.push(locked);
      chmodSync(locked, 0o000);
      expect(() => statSync(join(locked, 'plan.md'))).toThrow(
        expect.objectContaining({ code: 'EACCES' }),
      );

      for (const [text, kind] of [
        ['locked/plan.md', 'markdown'],
        ['locked/plan', 'wiki'],
        ['locked/plan.pdf', 'markdown'],
      ] as const) {
        const { target, openPath } = await followLink(text, kind);

        expect(target).toEqual({ kind: 'unreadable', errCode: 'EACCES' });
        expect(openPath).not.toHaveBeenCalled();
      }
    },
  );

  test('an extensionless link to a file without a Markdown extension is refused by the safe-open function', async () => {
    writeFileSync(join(noteFolder, 'setup'), '#!/bin/sh\n');

    const { opened, openPath } = await followLink('setup', 'markdown');

    expect(opened).toEqual({ ok: false, reason: 'extension-blocked' });
    expect(openPath).not.toHaveBeenCalled();
  });

  test.skipIf(!TEMPORARY_FOLDERS_IGNORE_CASE)(
    'a link whose letter case differs from the note on disk names the note as it is spelled on disk',
    async () => {
      for (const [text, kind] of [
        ['packing list', 'wiki'],
        ['PACKING LIST.md', 'markdown'],
      ] as const) {
        const { target } = await followLink(text, kind);

        expect(target).toEqual({
          kind: 'markdown-file',
          path: join(noteFolder, 'Packing List.md'),
        });
      }
    },
  );

  test.skipIf(process.platform !== 'win32')(
    'refuses a blocklisted file reached through a trailing dot, a trailing space or an alternate data stream',
    async () => {
      writeFileSync(join(noteFolder, 'evil.exe'), 'MZ');
      writeFileSync(join(noteFolder, 'notes.txt'), 'notes');
      writeFileSync(join(noteFolder, 'notes.txt:evil.exe'), 'MZ');

      for (const text of ['evil.exe.', 'evil.exe%20', 'notes.txt:evil.exe']) {
        const { target, openPath } = await followLink(text, 'markdown');

        expect(target).toMatchObject({ kind: 'blocked' });
        expect(openPath).not.toHaveBeenCalled();
      }
    },
  );
});

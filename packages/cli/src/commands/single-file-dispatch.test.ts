import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  decideSingleFileTarget,
  hasMarkdownExtension,
  isFileishTarget,
  resolveRootDispatch,
  scanRootArgv,
} from './single-file-dispatch.ts';

const SUBCOMMANDS = new Set(['start', 'init', 'mcp', 'ui', 'preview', 'history']);

function isFileishWith(existing: Set<string>): (t: string) => boolean {
  return (t) => hasMarkdownExtension(t) || existing.has(t);
}

describe('scanRootArgv', () => {
  test('collects positional operands, strips global options', () => {
    expect(scanRootArgv(['notes.md']).operands).toEqual(['notes.md']);
    expect(scanRootArgv(['--no-color', 'notes.md']).operands).toEqual(['notes.md']);
    expect(scanRootArgv(['--log-level', 'debug', 'notes.md']).operands).toEqual(['notes.md']);
    expect(scanRootArgv(['--log-level=debug', 'notes.md']).operands).toEqual(['notes.md']);
    expect(scanRootArgv(['open', 'doc']).operands).toEqual(['open', 'doc']);
  });

  test('extracts --cwd (space + equals form), consuming its value', () => {
    expect(scanRootArgv(['--cwd', '/foo', 'notes.md']).cwd).toBe('/foo');
    expect(scanRootArgv(['--cwd=/bar', 'notes.md']).cwd).toBe('/bar');
    expect(scanRootArgv(['--cwd', '/foo', 'notes.md']).operands).toEqual(['notes.md']);
  });

  test('help/version flags short-circuit to terminal (passthrough to Commander)', () => {
    expect(scanRootArgv(['--help']).sawTerminalFlag).toBe(true);
    expect(scanRootArgv(['-h']).sawTerminalFlag).toBe(true);
    expect(scanRootArgv(['--version']).sawTerminalFlag).toBe(true);
    expect(scanRootArgv(['-V']).sawTerminalFlag).toBe(true);
    expect(scanRootArgv(['notes.md']).sawTerminalFlag).toBe(false);
  });
});

describe('decideSingleFileTarget', () => {
  const opts = (existing: string[] = []) => ({
    knownSubcommands: SUBCOMMANDS,
    isFileish: isFileishWith(new Set(existing)),
  });

  test('a .md / .mdx operand routes to single-file open', () => {
    expect(decideSingleFileTarget(['notes.md'], opts())).toBe('notes.md');
    expect(decideSingleFileTarget(['./a/b.mdx'], opts())).toBe('./a/b.mdx');
  });

  test('an existing file (no markdown ext) routes to single-file open', () => {
    expect(decideSingleFileTarget(['README'], opts(['README']))).toBe('README');
  });

  test('a known subcommand is left for Commander (passthrough)', () => {
    expect(decideSingleFileTarget(['start'], opts())).toBeNull();
    expect(decideSingleFileTarget(['init'], opts())).toBeNull();
    expect(decideSingleFileTarget(['start'], opts(['start']))).toBeNull();
  });

  test('no operand → passthrough', () => {
    expect(decideSingleFileTarget([], opts())).toBeNull();
  });

  test('a non-fileish first operand → passthrough (Commander reports unknown command)', () => {
    expect(decideSingleFileTarget(['totally-unknown'], opts())).toBeNull();
  });
});

describe('hasMarkdownExtension', () => {
  test('matches .md / .mdx case-insensitively only at the end', () => {
    expect(hasMarkdownExtension('notes.md')).toBe(true);
    expect(hasMarkdownExtension('notes.MDX')).toBe(true);
    expect(hasMarkdownExtension('notes.markdown')).toBe(false);
    expect(hasMarkdownExtension('md')).toBe(false);
    expect(hasMarkdownExtension('a.md.txt')).toBe(false);
  });
});

describe('isFileishTarget (fs-backed predicate)', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'ok-fileish-'));
    writeFileSync(join(dir, 'note.md'), '# note');
    writeFileSync(join(dir, 'data.json'), '{}');
    mkdirSync(join(dir, 'a-folder'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('a markdown-extension token is fileish (even if it does not exist)', () => {
    expect(isFileishTarget(join(dir, 'missing.md'), 'missing.md')).toBe(true);
  });

  test('an existing regular file is fileish', () => {
    expect(isFileishTarget(join(dir, 'data.json'), 'data.json')).toBe(true);
    expect(isFileishTarget(join(dir, 'note.md'), 'note.md')).toBe(true);
  });

  test('an existing DIRECTORY is NOT fileish — so `open-knowledge open <folder>` falls through to the open command', () => {
    expect(isFileishTarget(join(dir, 'a-folder'), 'a-folder')).toBe(false);
  });

  test('a non-existent non-markdown token is not fileish', () => {
    expect(isFileishTarget(join(dir, 'nope'), 'nope')).toBe(false);
  });
});

describe('brain root override matrix', () => {
  const ROOT = '/abs/project';
  const combos = (
    flag: string,
  ): Array<{ name: string; argv: string[]; fileTarget: string | null }> => [
    {
      name: `${flag} space syntax, flag before target, with extension`,
      argv: [flag, ROOT, 'notes.md'],
      fileTarget: '/base/notes.md',
    },
    {
      name: `${flag} space syntax, flag after target, with extension`,
      argv: ['notes.md', flag, ROOT],
      fileTarget: '/base/notes.md',
    },
    {
      name: `${flag} equals syntax, flag before target, with extension`,
      argv: [`${flag}=${ROOT}`, 'notes.md'],
      fileTarget: '/base/notes.md',
    },
    {
      name: `${flag} equals syntax, flag after target, with extension`,
      argv: ['notes.md', `${flag}=${ROOT}`],
      fileTarget: '/base/notes.md',
    },
    {
      name: `${flag} space syntax, flag before target, no extension`,
      argv: [flag, ROOT, 'notes'],
      fileTarget: null,
    },
    {
      name: `${flag} space syntax, flag after target, no extension`,
      argv: ['notes', flag, ROOT],
      fileTarget: null,
    },
    {
      name: `${flag} equals syntax, flag before target, no extension`,
      argv: [`${flag}=${ROOT}`, 'notes'],
      fileTarget: null,
    },
    {
      name: `${flag} equals syntax, flag after target, no extension`,
      argv: ['notes', `${flag}=${ROOT}`],
      fileTarget: null,
    },
  ];
  const dispatchOf = (argv: string[]) =>
    resolveRootDispatch(argv, {
      knownSubcommands: SUBCOMMANDS,
      cwd: '/base',
      isFileish: (_abs, token) => hasMarkdownExtension(token),
      resolvePath: (base, token) => (token.startsWith('/') ? token : `${base}/${token}`),
    });

  for (const combo of combos('--brain')) {
    test(`${combo.name} → brain root is carried, never an operand`, () => {
      const scanned = scanRootArgv(combo.argv);
      expect(scanned.brain).toBe(ROOT);
      expect(scanned.operands).not.toContain(ROOT);

      const dispatch = dispatchOf(combo.argv);

      if (combo.fileTarget === null) {
        expect(dispatch).toBeNull();
        expect(scanned.operands).toEqual(['notes']);
      } else {
        expect(dispatch).toEqual({ absPath: combo.fileTarget, brainRoot: ROOT });
      }
    });
  }

  test('no override → null brain root (ancestor walk decides)', () => {
    const dispatch = resolveRootDispatch(['notes.md'], {
      knownSubcommands: SUBCOMMANDS,
      cwd: '/base',
      isFileish: (_abs, token) => hasMarkdownExtension(token),
      resolvePath: (base, token) => (token.startsWith('/') ? token : `${base}/${token}`),
    });
    expect(dispatch).toEqual({ absPath: '/base/notes.md', brainRoot: null });
  });

  test('an option the file launcher does not know leaves argv to the command parser', () => {
    for (const argv of [
      ['notes.md', '--project', ROOT],
      ['notes.md', `--project=${ROOT}`],
      ['--project', 'draft.md', 'notes.md'],
      ['--project', 'notes.md', 'exec', 'pwd'],
      ['notes.md', '--colour'],
    ])
      expect(dispatchOf(argv), argv.join(' ')).toBeNull();
    expect(
      dispatchOf(['--no-color', '--log-level', 'debug', 'notes.md', `--brain=${ROOT}`]),
    ).toEqual({ absPath: '/base/notes.md', brainRoot: ROOT });
  });

  test('--scope value is not mistaken for an operand', () => {
    expect(scanRootArgv(['open', '--skill', '--scope', 'user', 'my-skill']).operands).toEqual([
      'open',
      'my-skill',
    ]);
  });

  test('help/version still short-circuits the dispatch', () => {
    expect(
      resolveRootDispatch(['--help', 'notes.md'], {
        knownSubcommands: SUBCOMMANDS,
        cwd: '/base',
        isFileish: () => true,
        resolvePath: (base, token) => `${base}/${token}`,
      }),
    ).toBeNull();
  });
});

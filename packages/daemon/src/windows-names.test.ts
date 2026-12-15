import { describe, expect, test } from 'vitest';
import { isLeafCaseVariant, type RelPath } from './asset-model.ts';
import {
  hostNameRulesOf,
  refusesHostName,
  type WindowsNameHazard,
  windowsNameHazard,
} from './windows-names.ts';

const rel = (path: string) => path as RelPath;

type Expected = WindowsNameHazard | 'case-variant' | null;

interface WindowsNameCase {
  readonly id: string;
  readonly rel: string;
  readonly seeds: readonly string[];
  readonly expected: Expected;
}

const deep = ['d'.repeat(60), 'e'.repeat(60), 'f'.repeat(60), 'g'.repeat(60)].join('/');

const WINDOWS_NAME_CASES: readonly WindowsNameCase[] = [
  { id: 'c00-control-normal', rel: 'normal.txt', seeds: [], expected: null },
  { id: 'c01-a-colon-b', rel: 'a:b.txt', seeds: [], expected: 'reserved-character' },
  { id: 'c02-a-colon-b-seed-a', rel: 'a:b.txt', seeds: ['a'], expected: 'reserved-character' },
  { id: 'c03-ab-colon-c-seed-ab', rel: 'ab:c.txt', seeds: ['ab'], expected: 'reserved-character' },
  {
    id: 'c04-sub-a-colon-b-seed',
    rel: 'sub/a:b.txt',
    seeds: ['sub/a'],
    expected: 'reserved-character',
  },
  { id: 'c05-notes-trailing-colon', rel: 'notes.txt:', seeds: [], expected: 'reserved-character' },
  {
    id: 'c06-notes-trailing-colon-seed',
    rel: 'notes.txt:',
    seeds: ['notes.txt'],
    expected: 'reserved-character',
  },
  { id: 'c07-trail-dot', rel: 'trail.', seeds: [], expected: 'trailing-dot-or-space' },
  {
    id: 'c08-trail-dot-seed-trail',
    rel: 'trail.',
    seeds: ['trail'],
    expected: 'trailing-dot-or-space',
  },
  { id: 'c09-trail-space', rel: 'trail ', seeds: [], expected: 'trailing-dot-or-space' },
  {
    id: 'c10-trail-space-seed-trail',
    rel: 'trail ',
    seeds: ['trail'],
    expected: 'trailing-dot-or-space',
  },
  { id: 'c11-q', rel: 'q?.txt', seeds: [], expected: 'reserved-character' },
  { id: 'c12-star', rel: 'star*.txt', seeds: [], expected: 'reserved-character' },
  { id: 'c13-CON', rel: 'CON', seeds: [], expected: 'device-name' },
  { id: 'c14-CON.txt', rel: 'CON.txt', seeds: [], expected: 'device-name' },
  { id: 'c15-con.txt', rel: 'con.txt', seeds: [], expected: 'device-name' },
  { id: 'c16-COM-sup1.txt', rel: 'COM\u00b9.txt', seeds: [], expected: 'device-name' },
  { id: 'c17-LPT0.txt', rel: 'LPT0.txt', seeds: [], expected: 'device-name' },
  { id: 'c18-rlo', rel: 'report\u202etxt.exe', seeds: [], expected: null },
  { id: 'c19-path-over-260', rel: `${deep}/leaf.txt`, seeds: [], expected: null },
  { id: 'c20-leaf-300', rel: 'x'.repeat(300), seeds: [], expected: 'too-long' },
  { id: 'c21-case-pair', rel: 'README.md', seeds: ['Readme.md'], expected: 'case-variant' },
  { id: 'c22-pipe', rel: 'pipe|.txt', seeds: [], expected: 'reserved-character' },
  { id: 'c23-quote', rel: 'quote".txt', seeds: [], expected: 'reserved-character' },
  { id: 'c24-plant-modify-seed', rel: 'normal2.txt', seeds: ['victim.txt'], expected: null },
];

function windowsVerdict(relPath: string, existing: readonly string[]): Expected {
  const hazard = windowsNameHazard(relPath);
  if (hazard !== null) return hazard;
  const variant = existing.some(
    (seed) => seed !== relPath && isLeafCaseVariant(rel(seed), rel(relPath)),
  );
  return variant ? 'case-variant' : null;
}

describe('the Windows name check', () => {
  test('classes every observed name case the way Windows treats it', () => {
    expect(WINDOWS_NAME_CASES).toHaveLength(25);
    const verdicts = Object.fromEntries(
      WINDOWS_NAME_CASES.map(({ id, rel: relPath, seeds }) => [id, windowsVerdict(relPath, seeds)]),
    );
    expect(verdicts).toEqual(
      Object.fromEntries(WINDOWS_NAME_CASES.map(({ id, expected }) => [id, expected])),
    );
  });

  test.each([
    ['COM\u00b2.txt'],
    ['COM\u00b3'],
    ['LPT\u00b9.log'],
    ['lpt\u00b2.txt'],
    ['LPT\u00b3.md'],
    ['COM0'],
    ['com0.txt'],
    ['LPT0'],
    ['COM9.tar.gz'],
    ['PRN.md'],
    ['aux.png'],
    ['NUL'],
    ['CON .txt'],
    ['docs/CON.md'],
    ['CON/notes.md'],
  ])('%j is a device name on Windows', (relPath) => {
    expect(windowsNameHazard(relPath)).toBe('device-name');
  });

  test.each([
    ['less<than.txt'],
    ['greater>than.txt'],
    ['back\\slash.txt'],
    ['a:b.md'],
    ['dir:x/notes.md'],
  ])('%j holds a character Windows reserves', (relPath) => {
    expect(windowsNameHazard(relPath)).toBe('reserved-character');
  });

  test.each(Array.from({ length: 31 }, (_unused, index) => [index + 1]))(
    'control character %i makes a name Windows cannot hold',
    (code) => {
      expect(windowsNameHazard(`bad${String.fromCharCode(code)}name.txt`)).toBe(
        'control-character',
      );
      expect(windowsNameHazard(`dir${String.fromCharCode(code)}/ok.txt`)).toBe('control-character');
    },
  );

  test.each([['notes.md.'], ['notes.md '], ['folder./notes.md'], ['folder /notes.md'], ['..']])(
    '%j ends a name with a dot or a space',
    (relPath) => {
      expect(windowsNameHazard(relPath)).toBe('trailing-dot-or-space');
    },
  );

  test.each([
    ['notes.md'],
    ['Q&A (draft).md'],
    ['.gitignore'],
    ['.github/workflows/ci.yml'],
    ['CONFIG.md'],
    ['console.log'],
    ['COM10.txt'],
    ['LPT.txt'],
    ['COM\u2074.txt'],
    ['my CON.txt'],
    ['caf\u00e9.png'],
    ['cafe\u0301.png'],
    ['screenshot\u202f2026.png'],
    ['emoji \u{1f600}.txt'],
    ['x'.repeat(255)],
    [`${'\u00e9'.repeat(255)}`],
  ])('%j lands as is on Windows', (relPath) => {
    expect(windowsNameHazard(relPath)).toBeNull();
  });

  test('counts a name over 255 UTF-16 units as too long for Windows, folders included', () => {
    expect(windowsNameHazard('x'.repeat(256))).toBe('too-long');
    expect(windowsNameHazard(`${'y'.repeat(256)}/ok.txt`)).toBe('too-long');
    expect(windowsNameHazard('\u{1f600}'.repeat(128))).toBe('too-long');
    expect(windowsNameHazard('\u{1f600}'.repeat(127))).toBeNull();
  });

  test('applies only where the host is Windows', () => {
    expect(hostNameRulesOf('win32')).toBe('windows');
    expect(hostNameRulesOf('darwin')).toBe('posix');
    expect(hostNameRulesOf('linux')).toBe('posix');
    expect(refusesHostName('a:b.txt', 'windows')).toBe(true);
    expect(refusesHostName('a:b.txt', 'posix')).toBe(false);
    expect(refusesHostName('normal.txt', 'windows')).toBe(false);
  });
});

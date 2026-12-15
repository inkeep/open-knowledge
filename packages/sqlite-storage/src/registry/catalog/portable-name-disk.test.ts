import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { portableNameKey } from './portable-name.ts';

type Pair = { readonly label: string; readonly first: string; readonly second: string };
type DiskAnswer = 'one file' | 'two files' | `refused by the disk (${string})`;
type Observed = Pair & { readonly disk: DiskAnswer; readonly keyJoins: boolean };

const CONTROL: Pair = { label: 'letter case', first: 'Notes.md', second: 'notes.md' };

const PAIRS: readonly Pair[] = [
  CONTROL,
  { label: 'ſ and s', first: 'noteſ.md', second: 'notes.md' },
  { label: 'ς and σ', first: 'λόγος.md', second: 'λόγοσ.md' },
  { label: 'µ and μ', first: 'µm.md', second: 'μm.md' },
  { label: 'ß and ss', first: 'Straße.md', second: 'strasse.md' },
  { label: 'ẞ and ss', first: 'STRAẞE.md', second: 'strasse.md' },
  { label: 'ﬁ and fi', first: 'ﬁle.md', second: 'file.md' },
  { label: 'ŉ and ʼn', first: 'ŉ.md', second: 'ʼn.md' },
  { label: 'ı and i', first: 'Kısa.md', second: 'Kisa.md' },
  { label: 'Unicode form only', first: 'Caf\u00e9.md', second: 'Cafe\u0301.md' },
  { label: 'an accent, which the store allows', first: 'café.md', second: 'cafe.md' },
];

const EXPECTS_A_FOLDING_DISK =
  Boolean(process.env.CI) && (process.platform === 'darwin' || process.platform === 'win32');

let root: string | undefined;
let observed: readonly Observed[] = [];

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error ? String(error.code) : String(error);
}

function createExclusively(path: string): void {
  closeSync(openSync(path, 'wx'));
}

function diskAnswer(folder: string, pair: Pair): DiskAnswer {
  mkdirSync(folder);
  createExclusively(join(folder, pair.first));
  try {
    createExclusively(join(folder, pair.second));
    return 'two files';
  } catch (error) {
    const code = errorCode(error);
    return code === 'EEXIST' ? 'one file' : `refused by the disk (${code})`;
  }
}

function commandOutput(command: string, args: readonly string[]): string {
  return execFileSync(command, args, {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function lineValue(output: string, label: RegExp): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const match = label.exec(line);
    if (match !== null) return line.slice(match[0].length).trim();
  }
  return undefined;
}

function volumeFilesystem(folder: string): string {
  try {
    if (process.platform === 'darwin') {
      const device = commandOutput('df', ['-P', folder]).trim().split('\n').at(-1)?.split(/\s+/)[0];
      if (device === undefined) return 'unknown (df named no device)';
      const personality = lineValue(
        commandOutput('diskutil', ['info', device]),
        /^\s*File System Personality:/,
      );
      return `${personality ?? 'unknown personality'} on ${device}`;
    }
    if (process.platform === 'win32') {
      const drive = parse(folder).root.replace(/\\$/, '');
      const name = lineValue(
        commandOutput('fsutil', ['fsinfo', 'volumeinfo', drive]),
        /^\s*File System Name\s*:/,
      );
      return `${name ?? 'unknown file system'} on ${drive}`;
    }
    return commandOutput('stat', ['-f', '-c', '%T', folder]).trim();
  } catch (error) {
    return `unknown (${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)})`;
  }
}

beforeAll(() => {
  const folder = mkdtempSync(join(tmpdir(), 'ok-portable-name-disk-'));
  root = folder;
  observed = PAIRS.map((pair, index) => ({
    ...pair,
    disk: diskAnswer(join(folder, String(index)), pair),
    keyJoins: portableNameKey(pair.first) === portableNameKey(pair.second),
  }));
  console.info(`volume holding ${folder}: ${volumeFilesystem(folder)}`);
  for (const row of observed)
    console.info(
      `${row.label}: ${row.first} beside ${row.second} is ${row.disk} on this disk, and the store ${row.keyJoins ? 'refuses' : 'allows'} the pair`,
    );
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

test('on a CI Mac or Windows runner the disk stores Notes.md and notes.md as one file, so the check below sees a disk that folds names', () => {
  const control = observed[0];
  if (!EXPECTS_A_FOLDING_DISK) {
    expect(['one file', 'two files']).toContain(control?.disk);
    return;
  }
  expect(
    control?.disk,
    `this disk does not fold letter case: ${CONTROL.first} and ${CONTROL.second} are two files here, so no pair was checked against a disk that folds names`,
  ).toBe('one file');
});

test('each listed pair that this disk stores as one file has one portable name key, so the store refuses it before it can reach the disk', () => {
  expect(
    PAIRS.filter((pair) => pair.first === pair.second).map((pair) => pair.label),
    'listed pairs whose two names are one string, so every disk would answer one file for them',
  ).toEqual([]);
  if (EXPECTS_A_FOLDING_DISK)
    expect(
      observed
        .filter((row) => row.disk !== 'one file' && row.disk !== 'two files')
        .map((row) => `${row.label}: ${row.disk}`),
      'listed pairs this disk refused to create, so none of them was checked',
    ).toEqual([]);
  const keptApart = observed.filter((row) => row.keyJoins && row.disk === 'two files');
  if (keptApart.length > 0)
    console.info(
      `the store refuses these pairs, which this disk keeps apart: ${keptApart.map((row) => row.label).join('; ')}`,
    );
  expect(
    observed.filter((row) => row.disk === 'one file' && !row.keyJoins).map((row) => row.label),
    'listed pairs this disk stores as one file that the store would let share a folder',
  ).toEqual([]);
});

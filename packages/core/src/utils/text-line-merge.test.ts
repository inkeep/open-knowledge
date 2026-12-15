import { describe, expect, test } from 'vitest';
import { mergeTextLines } from './text-line-merge.ts';

const WORK = 4_000_000;

describe('mergeTextLines', () => {
  test('disjoint line edits merge with every untouched byte kept, CRLF, tabs and no final newline included', () => {
    const base =
      'def a():\r\n\treturn 1\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 3';
    const ours =
      'def a():\r\n\treturn 10\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 3';
    const theirs =
      'def a():\r\n\treturn 1\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 30';

    expect(mergeTextLines(base, ours, theirs, WORK)).toEqual({
      kind: 'merged',
      text: 'def a():\r\n\treturn 10\r\n\r\ndef b():\r\n\treturn 2\r\n\r\ndef c():\r\n\treturn 30',
      lineCount: 8,
    });
  });

  test('edits to the same line are a conflict carrying each side of the region', () => {
    const base = 'name: app\nversion: 1\nport: 80\nhost: a\nmode: dev\n';
    const ours = 'name: app\nversion: 1\nport: 8080\nhost: a\nmode: dev\n';
    const theirs = 'name: app\nversion: 1\nport: 9090\nhost: a\nmode: dev\n';

    expect(mergeTextLines(base, ours, theirs, WORK)).toEqual({
      kind: 'conflicts',
      conflicts: [
        { baseLine: 2, base: 'port: 80\n', ours: 'port: 8080\n', theirs: 'port: 9090\n' },
      ],
    });
  });

  test('a byte order mark on an untouched first line survives a merge', () => {
    const base = '\uFEFF{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}\n';
    const ours = '\uFEFF{\n  "a": 10,\n  "b": 2,\n  "c": 3\n}\n';
    const theirs = '\uFEFF{\n  "a": 1,\n  "b": 2,\n  "c": 30\n}\n';

    expect(mergeTextLines(base, ours, theirs, WORK)).toEqual({
      kind: 'merged',
      text: '\uFEFF{\n  "a": 10,\n  "b": 2,\n  "c": 30\n}\n',
      lineCount: 5,
    });
  });

  test('nested YAML indentation and untouched mixed line endings are kept byte for byte', () => {
    const base = 'root:\r\n  child:\n    - one\r\n    - two\n  other: x\r\nlast: y\n';
    const ours = 'root:\r\n  child:\n    - uno\r\n    - two\n  other: x\r\nlast: y\n';
    const theirs = 'root:\r\n  child:\n    - one\r\n    - two\n  other: x\r\nlast: z\n';

    expect(mergeTextLines(base, ours, theirs, WORK)).toEqual({
      kind: 'merged',
      text: 'root:\r\n  child:\n    - uno\r\n    - two\n  other: x\r\nlast: z\n',
      lineCount: 6,
    });
  });

  test('the same change made on both sides merges as that change', () => {
    const base = 'graph TD\n  A --> B\n  B --> C\n';
    const both = 'graph TD\n  A --> B\n  B --> D\n';

    expect(mergeTextLines(base, both, both, WORK)).toEqual({
      kind: 'merged',
      text: both,
      lineCount: 3,
    });
  });

  test('a deletion on one side and an insertion on the other both land', () => {
    const base = 'all:\n\tbuild\n\nbuild:\n\tcc main.c\n\nclean:\n\trm -f main\n';
    const ours = 'all:\n\tbuild\n\nbuild:\n\tcc main.c\n';
    const theirs = 'all:\n\tbuild test\n\nbuild:\n\tcc main.c\n\nclean:\n\trm -f main\n';

    expect(mergeTextLines(base, ours, theirs, WORK)).toEqual({
      kind: 'merged',
      text: 'all:\n\tbuild test\n\nbuild:\n\tcc main.c\n',
      lineCount: 5,
    });
  });

  test('both sides appending different lines at the end is a conflict', () => {
    const base = 'one\ntwo\n';

    expect(mergeTextLines(base, 'one\ntwo\nmine\n', 'one\ntwo\ntheirs\n', WORK)).toEqual({
      kind: 'conflicts',
      conflicts: [{ baseLine: 2, base: '', ours: 'mine\n', theirs: 'theirs\n' }],
    });
  });

  test('a file that uses lone carriage returns merges line by line', () => {
    const base = 'a\rb\rc\rd\re';

    expect(mergeTextLines(base, 'a\rB\rc\rd\re', 'a\rb\rc\rD\re', WORK)).toEqual({
      kind: 'merged',
      text: 'a\rB\rc\rD\re',
      lineCount: 5,
    });
  });

  test('edits on two touching lines count as overlapping and are a conflict', () => {
    expect(mergeTextLines('a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nb\nC\nd\n', WORK)).toEqual({
      kind: 'conflicts',
      conflicts: [{ baseLine: 1, base: 'b\nc\n', ours: 'B\nc\n', theirs: 'b\nC\n' }],
    });
  });

  test('one replaced row on each side of a file of identical rows lands at its own row', () => {
    const rows = Array.from({ length: 4_000 }, () => 'same,row\n');
    const withRow = (index: number, row: string): string =>
      rows.map((existing, at) => (at === index ? row : existing)).join('');
    const merged = [...rows];
    merged[10] = 'ours,row\n';
    merged[3_990] = 'theirs,row\n';

    expect(
      mergeTextLines(
        rows.join(''),
        withRow(10, 'ours,row\n'),
        withRow(3_990, 'theirs,row\n'),
        WORK,
      ),
    ).toEqual({ kind: 'merged', text: merged.join(''), lineCount: 4_000 });
  });

  test('one edit at each end of a file of 140,000 short lines merges', () => {
    const rows = Array.from({ length: 140_000 }, (_, index) => `${index % 10}\n`);
    const ours = ['first\n', ...rows.slice(1)];
    const theirs = [...rows.slice(0, -1), 'last\n'];
    const merged = ['first\n', ...rows.slice(1, -1), 'last\n'];

    expect(mergeTextLines(rows.join(''), ours.join(''), theirs.join(''), WORK)).toEqual({
      kind: 'merged',
      text: merged.join(''),
      lineCount: 140_000,
    });
  });

  test('edits scattered across a large file on both sides exceed the work budget', () => {
    const rows = Array.from({ length: 20_000 }, (_, index) => `${index}\n`);
    const editedEvery = (offset: number, mark: string): string =>
      rows.map((row, index) => (index % 20 === offset ? `${mark}${row}` : row)).join('');

    expect(mergeTextLines(rows.join(''), editedEvery(0, 'o'), editedEvery(10, 't'), WORK)).toEqual({
      kind: 'over-budget',
    });
  });
});

import * as fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { formatShellCommand } from './shell-command-format';

describe('formatShellCommand', () => {
  test('laying a command out never drops or invents a character', () => {
    const shellish = fc.string({
      unit: fc.constantFrom(
        'a',
        'b',
        ' ',
        '\t',
        '\n',
        ';',
        '&',
        '|',
        '#',
        '"',
        "'",
        '\\',
        '`',
        '$',
        '(',
        ')',
        '{',
        '}',
        '<',
        '>',
        '\u00a0',
        '\u200b',
        '\ufeff',
      ),
      maxLength: 60,
    });
    const ink = (text: string): string => text.replace(/[ \t\n]/g, '');
    fc.assert(
      fc.property(shellish, (command) => {
        const lines = formatShellCommand(command).map((line) => line.text);
        expect(ink(lines.join('\n'))).toBe(ink(command));
      }),
    );
  });

  test('an empty or whitespace command yields no lines', () => {
    expect(formatShellCommand('')).toEqual([]);
    expect(formatShellCommand('   \n  ')).toEqual([]);
  });
});

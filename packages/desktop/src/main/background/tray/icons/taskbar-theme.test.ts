import { describe, expect, it } from 'vitest';
import { parseSystemUsesLightTheme, readWindowsDarkTaskbar, regExePath } from './taskbar-theme.ts';

const output = (value: string) =>
  `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    SystemUsesLightTheme    REG_DWORD    ${value}\r\n\r\n`;

const answering =
  (error: Error | null, stdout: string) =>
  (
    _file: string,
    _args: readonly string[],
    _options: unknown,
    callback: (e: Error | null, s: string) => void,
  ) =>
    callback(error, stdout);

describe('parseSystemUsesLightTheme', () => {
  it('reads the taskbar light flag from reg query output', () => {
    expect(parseSystemUsesLightTheme(output('0x1'))).toBe(true);
    expect(parseSystemUsesLightTheme(output('0x0'))).toBe(false);
  });
});

describe('readWindowsDarkTaskbar', () => {
  it('reports a dark taskbar for 0x0 and a light one for 0x1', async () => {
    expect(await readWindowsDarkTaskbar({ execFile: answering(null, output('0x0')) })).toEqual({
      dark: true,
    });
    expect(await readWindowsDarkTaskbar({ execFile: answering(null, output('0x1')) })).toEqual({
      dark: false,
    });
  });

  it('says which stage failed instead of guessing a theme', async () => {
    const error = new Error('spawn reg.exe ENOENT');
    expect(await readWindowsDarkTaskbar({ execFile: answering(error, '') })).toEqual({
      failure: 'query-failed',
      error,
    });
    expect(await readWindowsDarkTaskbar({ execFile: answering(null, 'nothing useful') })).toEqual({
      failure: 'unparsed',
      output: 'nothing useful',
    });
  });

  it('runs reg.exe from System32 under SystemRoot, whatever its key case', () => {
    expect(regExePath({ systemroot: 'D:\\Win' })).toBe('D:\\Win\\System32\\reg.exe');
    expect(regExePath({})).toBe('C:\\Windows\\System32\\reg.exe');
  });
});

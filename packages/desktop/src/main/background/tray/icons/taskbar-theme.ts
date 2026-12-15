import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { getWindowsEnvValue } from '../../../../shared/windows-env.ts';

const PERSONALIZE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

export type TaskbarThemeRead =
  | { readonly dark: boolean }
  | { readonly failure: 'query-failed'; readonly error: unknown }
  | { readonly failure: 'unparsed'; readonly output: string };

type ExecFile = (
  file: string,
  args: readonly string[],
  options: { readonly windowsHide: boolean; readonly timeout: number },
  callback: (error: Error | null, stdout: string) => void,
) => void;

export function parseSystemUsesLightTheme(output: string): boolean | null {
  const match = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output);
  return match?.[1] === undefined ? null : Number.parseInt(match[1], 16) !== 0;
}

export function regExePath(env: Record<string, string | undefined>): string {
  return win32.join(getWindowsEnvValue(env, 'SystemRoot') ?? 'C:\\Windows', 'System32', 'reg.exe');
}

export function readWindowsDarkTaskbar(
  deps: { readonly env?: Record<string, string | undefined>; readonly execFile?: ExecFile } = {},
): Promise<TaskbarThemeRead> {
  const run = deps.execFile ?? (execFile as unknown as ExecFile);
  return new Promise((resolve) => {
    run(
      regExePath(deps.env ?? process.env),
      ['query', PERSONALIZE_KEY, '/v', 'SystemUsesLightTheme'],
      { windowsHide: true, timeout: 5_000 },
      (error, stdout) => {
        if (error) return resolve({ failure: 'query-failed', error });
        const light = parseSystemUsesLightTheme(stdout);
        resolve(light === null ? { failure: 'unparsed', output: stdout } : { dark: !light });
      },
    );
  });
}

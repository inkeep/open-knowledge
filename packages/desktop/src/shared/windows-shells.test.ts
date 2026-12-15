import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { describe, expect, test } from 'vitest';
import { type DetectWindowsShellOptions, detectWindowsShell } from './windows-shells.ts';

const ENV = {
  ProgramFiles: 'C:\\Program Files',
  ProgramW6432: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\alice',
  LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
  PATH: 'C:\\Windows\\System32',
};

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const WINDOWS_APPS = 'C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps';

function existing(paths: readonly string[]): (path: string) => boolean {
  const lower = new Set(paths.map((path) => path.toLowerCase()));
  return (path) => lower.has(path.toLowerCase());
}

function windows(overrides: Partial<DetectWindowsShellOptions> = {}): DetectWindowsShellOptions {
  return {
    pathProbe: () => null,
    listDirectory: () => [],
    shellExists: existing([]),
    ...overrides,
  };
}

function detectWindowsShells(
  env: Parameters<typeof detectWindowsShell>[1],
  options: DetectWindowsShellOptions,
): Readonly<Record<WindowsTerminalShell, string | null>> {
  return {
    pwsh: detectWindowsShell('pwsh', env, options),
    windows_powershell: detectWindowsShell('windows_powershell', env, options),
    cmd: detectWindowsShell('cmd', env, options),
    git_bash: detectWindowsShell('git_bash', env, options),
  };
}

function onPath(found: Readonly<Record<string, string>>): DetectWindowsShellOptions['pathProbe'] {
  return (command) => found[command] ?? null;
}

describe('detectWindowsShells', () => {
  test('reports the executable of every shell installed in the standard places', () => {
    expect(
      detectWindowsShells(
        ENV,
        windows({ shellExists: existing([PWSH, WINDOWS_POWERSHELL, CMD, GIT_BASH]) }),
      ),
    ).toEqual({
      pwsh: PWSH,
      windows_powershell: WINDOWS_POWERSHELL,
      cmd: CMD,
      git_bash: GIT_BASH,
    });
  });

  test('reports every shell as not found when none of their files exist', () => {
    expect(detectWindowsShells(ENV, windows())).toEqual({
      pwsh: null,
      windows_powershell: null,
      cmd: null,
      git_bash: null,
    });
  });

  describe('PowerShell 7', () => {
    test('is found where pwsh on PATH points', () => {
      const scoopPwsh = 'C:\\Users\\alice\\scoop\\apps\\pwsh\\current\\pwsh.exe';
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ pwsh: scoopPwsh }),
            shellExists: existing([scoopPwsh, PWSH]),
          }),
        ).pwsh,
      ).toBe(scoopPwsh);
    });

    test('is found in Program Files when PATH does not name it', () => {
      expect(detectWindowsShells(ENV, windows({ shellExists: existing([PWSH]) })).pwsh).toBe(PWSH);
    });

    test('is found through a Microsoft.PowerShell package alias in WindowsApps', () => {
      const alias = `${WINDOWS_APPS}\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe`;
      expect(
        detectWindowsShells(
          ENV,
          windows({
            listDirectory: (path) =>
              path === WINDOWS_APPS ? ['Other.App_1', 'Microsoft.PowerShell_8wekyb3d8bbwe'] : [],
            shellExists: existing([alias, `${WINDOWS_APPS}\\Other.App_1\\pwsh.exe`]),
          }),
        ).pwsh,
      ).toBe(alias);
    });

    test('is not found when no candidate exists', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({ shellExists: existing([WINDOWS_POWERSHELL, CMD, GIT_BASH]) }),
        ).pwsh,
      ).toBeNull();
    });
  });

  test('finds Windows PowerShell and Command Prompt in the Windows directory only when they exist', () => {
    const env = { ...ENV, SystemRoot: 'D:\\WINNT' };
    const shellsWithBoth = detectWindowsShells(
      env,
      windows({
        shellExists: existing([
          'D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
          'D:\\WINNT\\System32\\cmd.exe',
          WINDOWS_POWERSHELL,
          CMD,
        ]),
      }),
    );
    expect(shellsWithBoth.windows_powershell).toBe(
      'D:\\WINNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
    expect(shellsWithBoth.cmd).toBe('D:\\WINNT\\System32\\cmd.exe');

    const shellsWithNeither = detectWindowsShells(
      env,
      windows({ shellExists: existing([WINDOWS_POWERSHELL, CMD]) }),
    );
    expect(shellsWithNeither.windows_powershell).toBeNull();
    expect(shellsWithNeither.cmd).toBeNull();
  });

  describe('Git Bash', () => {
    test.each([
      ['a 64-bit install in Program Files', GIT_BASH],
      ['a 32-bit install in Program Files (x86)', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'],
      [
        'a per-user install in the Programs folder',
        'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
      ],
      ['an install that only has usr\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'],
      [
        'a Scoop install in the profile',
        'C:\\Users\\alice\\scoop\\apps\\git\\current\\bin\\bash.exe',
      ],
    ])('is found for %s', (_install, bash) => {
      expect(detectWindowsShells(ENV, windows({ shellExists: existing([bash]) })).git_bash).toBe(
        bash,
      );
    });

    test('is found in the install folder two levels above cmd\\git.exe on PATH', () => {
      const portable = 'C:\\Users\\alice\\Tools\\PortableGit';
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ git: `${portable}\\cmd\\git.exe` }),
            shellExists: existing([`${portable}\\bin\\bash.exe`, GIT_BASH]),
          }),
        ).git_bash,
      ).toBe(`${portable}\\bin\\bash.exe`);
    });

    test('is not found when no bash.exe exists at any candidate', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ git: 'C:\\Program Files\\Git\\cmd\\git.exe' }),
            shellExists: existing(['C:\\Program Files\\Git\\cmd\\git.exe', PWSH, CMD]),
          }),
        ).git_bash,
      ).toBeNull();
    });
  });

  describe('locations other users can write to', () => {
    test('a Git for Windows that PATH finds at the drive root is offered, as the person already runs it', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ git: 'C:\\Git\\cmd\\git.exe' }),
            shellExists: existing(['C:\\Git\\cmd\\git.exe', 'C:\\Git\\bin\\bash.exe']),
          }),
        ).git_bash,
      ).toBe('C:\\Git\\bin\\bash.exe');
    });

    test('a Git that PATH finds on a network share is not trusted', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ git: '\\\\fileserver\\tools\\Git\\cmd\\git.exe' }),
            shellExists: existing(['\\\\fileserver\\tools\\Git\\bin\\bash.exe']),
          }),
        ).git_bash,
      ).toBeNull();
    });

    test('a Git Bash at the drive root that PATH does not lead to is not offered', () => {
      expect(
        detectWindowsShells(
          { ...ENV, ProgramFiles: 'C:\\' },
          windows({ shellExists: existing(['C:\\Git\\bin\\bash.exe']) }),
        ).git_bash,
      ).toBeNull();
    });

    test('a pwsh on PATH outside the protected folders is not offered', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ pwsh: 'D:\\Tools\\pwsh.exe' }),
            shellExists: existing(['D:\\Tools\\pwsh.exe']),
          }),
        ).pwsh,
      ).toBeNull();
    });

    test('a profile is matched on a folder boundary, not a name prefix', () => {
      expect(
        detectWindowsShells(
          { ...ENV, USERPROFILE: 'C:\\Users\\al' },
          windows({
            shellExists: existing([
              'C:\\Users\\alice\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
            ]),
          }),
        ).git_bash,
      ).toBeNull();
    });

    test('a path that climbs out of a protected folder is judged where it lands', () => {
      expect(
        detectWindowsShells(
          ENV,
          windows({
            pathProbe: onPath({ pwsh: 'C:\\Program Files\\..\\Tools\\pwsh.exe' }),
            shellExists: existing([
              'C:\\Tools\\pwsh.exe',
              'C:\\Program Files\\..\\Tools\\pwsh.exe',
            ]),
          }),
        ).pwsh,
      ).toBeNull();
    });

    test('a protected pwsh wins over an unprotected one on PATH, while the Git that PATH finds wins over Program Files', () => {
      const shells = detectWindowsShells(
        ENV,
        windows({
          pathProbe: onPath({ pwsh: 'D:\\Tools\\pwsh.exe', git: 'C:\\Git\\cmd\\git.exe' }),
          shellExists: existing(['D:\\Tools\\pwsh.exe', PWSH, 'C:\\Git\\bin\\bash.exe', GIT_BASH]),
        }),
      );
      expect(shells.pwsh).toBe(PWSH);
      expect(shells.git_bash).toBe('C:\\Git\\bin\\bash.exe');
    });
  });

  describe('what is never returned as a shell', () => {
    test('a relative path or a non-.exe file is skipped even when it exists', () => {
      const relativePwsh = 'Tools\\pwsh.exe';
      const scriptPwsh = 'C:\\Users\\alice\\bin\\pwsh.cmd';
      const relativeRoots = {
        ...ENV,
        ProgramFiles: 'Program Files',
        ProgramW6432: 'Program Files',
      };
      for (const pwshOnPath of [relativePwsh, scriptPwsh]) {
        expect(
          detectWindowsShells(
            relativeRoots,
            windows({
              pathProbe: onPath({
                pwsh: pwshOnPath,
                git: 'C:\\Users\\alice\\Git\\cmd\\git.cmd',
              }),
              shellExists: existing([
                relativePwsh,
                scriptPwsh,
                'Program Files\\PowerShell\\7\\pwsh.exe',
                'Program Files\\Git\\bin\\bash.exe',
                'C:\\Users\\alice\\Git\\bin\\bash.exe',
              ]),
            }),
          ),
        ).toEqual({ pwsh: null, windows_powershell: null, cmd: null, git_bash: null });
      }
    });
  });

  test('one pass looks up each command on PATH once and checks each location once, outside any brain folder', () => {
    const lookups: string[] = [];
    const listed: string[] = [];
    const checked: string[] = [];
    const brainFolder = 'D:\\work\\brain';
    const env = {
      ...ENV,
      INIT_CWD: brainFolder,
      PWD: brainFolder,
      PATH: `${brainFolder}\\node_modules\\.bin;C:\\Program Files\\Git\\cmd;C:\\Windows\\System32`,
    };

    detectWindowsShells(env, {
      pathProbe: (command) => {
        lookups.push(command);
        return (
          {
            pwsh: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
            git: 'C:\\Program Files\\Git\\cmd\\git.exe',
          }[command] ?? null
        );
      },
      listDirectory: (path) => {
        listed.push(path);
        return ['Microsoft.PowerShell_8wekyb3d8bbwe'];
      },
      shellExists: (path) => {
        checked.push(path);
        return false;
      },
    });

    expect(lookups.toSorted()).toEqual(['git', 'pwsh']);
    expect(listed).toEqual([WINDOWS_APPS]);
    expect(checked).toContain(PWSH);
    expect(checked).toContain(GIT_BASH);
    expect(new Set(checked.map((path) => path.toLowerCase())).size).toBe(checked.length);
    const roots = [
      'c:\\program files\\',
      'c:\\program files (x86)\\',
      'c:\\windows\\',
      'c:\\users\\alice\\',
    ];
    for (const path of [...listed, ...checked]) {
      expect(roots.some((root) => path.toLowerCase().startsWith(root))).toBe(true);
    }
  });
});

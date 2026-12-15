import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { realProbeTimers } from './probe-spawn.ts';
import type { PathLookupChild, PathLookupSpawn } from './windows-path-lookup.ts';
import {
  type ListWindowsTerminalShellsDeps,
  listWindowsTerminalShells,
} from './windows-terminal-shells.ts';

const ENV = {
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\alice',
  LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
};

const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const GIT = 'C:\\Program Files\\Git\\cmd\\git.exe';
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

function existing(paths: readonly string[]): (path: string) => boolean {
  const lowered = new Set(paths.map((path) => path.toLowerCase()));
  return (path) => lowered.has(path.toLowerCase());
}

type WhereAnswer = readonly string[] | 'hangs' | 'cannot-start';

interface StartedLookup {
  readonly command: string;
  readonly killed: () => boolean;
}

function whereAnswering(onPath: Readonly<Record<string, WhereAnswer>>) {
  const started: StartedLookup[] = [];
  const spawnWhere: PathLookupSpawn = (_file, args) => {
    const command = (args[0] ?? '').replace(/^\$PATH:/u, '');
    const outputs: ((text: string) => void)[] = [];
    const closes: ((code: number | null) => void)[] = [];
    const errors: ((err: Error) => void)[] = [];
    let killed = false;
    const child: PathLookupChild = {
      onOutput: (cb) => outputs.push(cb),
      onClose: (cb) => closes.push(cb),
      onError: (cb) => errors.push(cb),
      kill: () => {
        killed = true;
      },
    };
    started.push({ command, killed: () => killed });
    const answer = onPath[command];
    void Promise.resolve().then(() => {
      if (answer === 'hangs') return;
      if (answer === 'cannot-start') {
        const err = Object.assign(new Error('spawn where.exe ENOENT'), { code: 'ENOENT' });
        for (const error of errors) error(err);
        return;
      }
      if (answer === undefined) {
        for (const close of closes) close(1);
        return;
      }
      for (const chunk of answer) for (const output of outputs) output(chunk);
      for (const close of closes) close(0);
    });
    return child;
  };
  return { spawnWhere, started };
}

function onThisPc(
  onPath: Readonly<Record<string, WhereAnswer>>,
  files: readonly string[],
  over: Partial<ListWindowsTerminalShellsDeps> = {},
): ListWindowsTerminalShellsDeps {
  return {
    platform: 'win32',
    env: ENV,
    spawnWhere: whereAnswering(onPath).spawnWhere,
    timers: realProbeTimers,
    shellExists: existing(files),
    listDirectory: () => [],
    ...over,
  };
}

function availability(status: Readonly<Record<string, 'found' | 'not-found' | 'unknown'>>) {
  return {
    shells: (['pwsh', 'windows_powershell', 'cmd', 'git_bash'] as const).map((shell) => ({
      shell,
      status: status[shell],
    })),
  };
}

describe('listing the Windows terminal shells on this computer', () => {
  it('marks every offered shell found, in a fixed order, on a PC that has all four', async () => {
    const answer = await listWindowsTerminalShells(
      onThisPc({ pwsh: [`${PWSH}\r\n`], git: [`${GIT}\r\n`] }, [
        PWSH,
        WINDOWS_POWERSHELL,
        CMD,
        GIT,
        GIT_BASH,
      ]),
    );

    expect(answer).toEqual({
      shells: [
        { shell: 'pwsh', status: 'found' },
        { shell: 'windows_powershell', status: 'found' },
        { shell: 'cmd', status: 'found' },
        { shell: 'git_bash', status: 'found' },
      ],
    });
  });

  it('marks PowerShell 7 and Git Bash not found on a PC that has neither', async () => {
    const answer = await listWindowsTerminalShells(onThisPc({}, [WINDOWS_POWERSHELL, CMD]));

    expect(answer).toEqual(
      availability({
        pwsh: 'not-found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'not-found',
      }),
    );
  });

  it('finds PowerShell 7 and Git Bash that only the PATH lookup locates', async () => {
    const profilePwsh = 'C:\\Users\\alice\\Tools\\PowerShell\\pwsh.exe';
    const profileGit = 'C:\\Users\\alice\\Tools\\Git\\cmd\\git.exe';
    const profileBash = 'C:\\Users\\alice\\Tools\\Git\\bin\\bash.exe';

    const answer = await listWindowsTerminalShells(
      onThisPc(
        {
          pwsh: ['C:\\Users\\alice\\Tools\\Power', 'Shell\\pwsh.exe\r\n'],
          git: [
            `C:\\Users\\alice\\Tools\\bin\\git.cmd\r\n${profileGit}\r\nC:\\Program Files\\Git\\mingw64\\bin\\git.exe\r\n`,
          ],
        },
        [profilePwsh, profileGit, profileBash, WINDOWS_POWERSHELL, CMD],
      ),
    );

    expect(answer).toEqual(
      availability({
        pwsh: 'found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'found',
      }),
    );
  });

  it('offers the Git Bash beside the Git that PATH finds, but not a pwsh only outside the protected locations', async () => {
    const answer = await listWindowsTerminalShells(
      onThisPc({ pwsh: ['D:\\Tools\\pwsh.exe\r\n'], git: ['C:\\Git\\cmd\\git.exe\r\n'] }, [
        'D:\\Tools\\pwsh.exe',
        'C:\\Git\\cmd\\git.exe',
        'C:\\Git\\bin\\bash.exe',
        WINDOWS_POWERSHELL,
        CMD,
      ]),
    );

    expect(answer).toEqual(
      availability({
        pwsh: 'not-found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'found',
      }),
    );
  });

  it.each(['darwin', 'linux'] as const)('offers no shells on %s', async (platform) => {
    const answer = await listWindowsTerminalShells(
      onThisPc({ pwsh: [`${PWSH}\r\n`], git: [`${GIT}\r\n`] }, [PWSH, GIT, GIT_BASH], {
        platform,
      }),
    );

    expect(answer).toEqual({ shells: [] });
  });

  it('answers once the five-second lookup timeout passes, with the shells the file checks found', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const profileGit = 'C:\\Users\\alice\\Tools\\Git\\cmd\\git.exe';
    const where = whereAnswering({ pwsh: 'hangs', git: 'hangs' });
    let settled = false;

    const answer = listWindowsTerminalShells(
      onThisPc(
        {},
        [PWSH, WINDOWS_POWERSHELL, CMD, profileGit, 'C:\\Users\\alice\\Tools\\Git\\bin\\bash.exe'],
        { spawnWhere: where.spawnWhere },
      ),
    ).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(where.started.map((lookup) => lookup.command).sort()).toEqual(['git', 'pwsh']);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(true);
    expect(await answer).toEqual(
      availability({
        pwsh: 'found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'unknown',
      }),
    );
    expect(where.started.map((lookup) => lookup.killed())).toEqual([true, true]);
  });

  it('reports PowerShell 7 and Git Bash as unchecked, not missing, when the PATH lookup times out and neither is at a fixed location', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const answer = listWindowsTerminalShells(
      onThisPc({ pwsh: 'hangs', git: 'hangs' }, [WINDOWS_POWERSHELL, CMD]),
    );
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await answer).toEqual(
      availability({
        pwsh: 'unknown',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'unknown',
      }),
    );
  });

  it('answers at once with the shells the file checks found when where.exe cannot start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let answered: unknown;

    void listWindowsTerminalShells(
      onThisPc({ pwsh: 'cannot-start', git: 'cannot-start' }, [
        PWSH,
        WINDOWS_POWERSHELL,
        CMD,
        'C:\\Users\\alice\\Tools\\Git\\bin\\bash.exe',
      ]),
    ).then((result) => {
      answered = result;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(answered).toEqual(
      availability({
        pwsh: 'found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'unknown',
      }),
    );
  });

  it('answers with the shells the file checks found when Node refuses to create the lookup process at all', async () => {
    const answer = listWindowsTerminalShells(
      onThisPc({}, [PWSH, WINDOWS_POWERSHELL, CMD], {
        spawnWhere: () => {
          throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM', syscall: 'spawn' });
        },
      }),
    );

    await expect(answer).resolves.toEqual(
      availability({
        pwsh: 'found',
        windows_powershell: 'found',
        cmd: 'found',
        git_bash: 'unknown',
      }),
    );
  });
});

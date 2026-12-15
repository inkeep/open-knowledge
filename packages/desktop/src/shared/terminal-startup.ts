import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fishSingleQuote, shellCommandFamily, shellSingleQuote } from '@inkeep/openknowledge-core';
import { commandWithManagedPath, shellSessionArgs } from './terminal-shell.ts';

export interface TerminalStartup {
  readonly args: string[] | string;
  readonly env: Record<string, string>;
  readonly launchIsForegroundJob: boolean;
  dispose(): void;
}

function sourceIfReadable(path: string): string {
  return `[ ! -r ${path} ] || . ${path}`;
}

function codexBinding(shellName: string, command: string): string | undefined {
  if (shellName === 'fish') {
    return `if not functions -q codex; function codex; ${fishSingleQuote(command)} $argv; end; end`;
  }
  if (shellName === 'zsh' || shellName === 'bash') {
    return `typeset -f codex >/dev/null 2>&1 || function codex { ${shellSingleQuote(command)} "$@"; }`;
  }
  return undefined;
}

export function prepareTerminalStartup(
  platform: NodeJS.Platform,
  shell: string,
  env: Record<string, string>,
  managedBinDirs: readonly string[],
  launch: string,
  options: { systemProfile?: string; codexCommand?: string } = {},
): TerminalStartup | null {
  if (
    platform === 'win32' ||
    managedBinDirs.length === 0 ||
    shellCommandFamily(shell) === 'fallback'
  )
    return null;
  const name = basename(shell);
  const complete = commandWithManagedPath(shell, 'true', managedBinDirs);
  const binding =
    options.codexCommand === undefined ? undefined : codexBinding(name, options.codexCommand);
  const finish = [binding, complete, ...(launch ? [launch, complete] : [])]
    .filter((step) => step !== undefined)
    .join('\n');
  const interactiveArgs = [...shellSessionArgs(platform, shell)];
  if (name === 'fish') {
    return {
      args: [...interactiveArgs, '--init-command', finish],
      env,
      launchIsForegroundJob: false,
      dispose() {},
    };
  }
  const dir = mkdtempSync(join(tmpdir(), 'ok-terminal-startup-'));
  const dispose = () => rmSync(dir, { recursive: true, force: true });
  try {
    if (name === 'zsh') {
      const wrapper = shellSingleQuote(dir);
      const initial =
        env.ZDOTDIR === undefined
          ? 'unset ZDOTDIR'
          : `export ZDOTDIR=${shellSingleQuote(env.ZDOTDIR)}`;
      const restore =
        'if [ "$__ok_zdotdir_set" = x ]; then export ZDOTDIR="$__ok_zdotdir"; else unset ZDOTDIR; fi';
      const capture = `__ok_zdotdir_set=\${ZDOTDIR+x}; __ok_zdotdir=\${ZDOTDIR-}`;
      const history = `case "\${HISTFILE-}" in ${wrapper}/*) HISTFILE="\${ZDOTDIR:-$HOME}/.zsh_history" ;; esac`;
      for (const stage of ['.zshenv', '.zprofile', '.zshrc', '.zlogin']) {
        const source = sourceIfReadable(`"\${ZDOTDIR-$HOME}/${stage}"`);
        const end =
          stage === '.zlogin' ? 'true' : stage === '.zshrc' ? '[[ ! -o login ]]' : 'false';
        writeFileSync(
          join(dir, stage),
          `${stage === '.zshenv' ? initial : restore}\n${history}\n${source}\n${capture}\nif ${end}; then\n${restore}\nunset __ok_zdotdir_set __ok_zdotdir\n${finish}\nelse\nexport ZDOTDIR=${wrapper}\nfi\n`,
          { mode: 0o600 },
        );
      }
      return {
        args: interactiveArgs,
        env: { ...env, ZDOTDIR: dir },
        launchIsForegroundJob: false,
        dispose,
      };
    }
    const file = join(dir, 'init.sh');
    const login = platform !== 'linux';
    if (name === 'bash') {
      const startup = login
        ? `${sourceIfReadable(shellSingleQuote(options.systemProfile ?? '/etc/profile'))}\nif [ -r "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile"; elif [ -r "$HOME/.bash_login" ]; then . "$HOME/.bash_login"; elif [ -r "$HOME/.profile" ]; then . "$HOME/.profile"; fi`
        : sourceIfReadable('"$HOME/.bashrc"');
      const logout = login
        ? `__ok_capture_exit() { __ok_previous_exit=\${3-}; }\neval "__ok_capture_exit $(trap -p EXIT)"\nunset -f __ok_capture_exit\ntrap '__ok_status=$?; if [ -r "$HOME/.bash_logout" ]; then . "$HOME/.bash_logout"; fi; if (exit "$__ok_status"); then eval "$__ok_previous_exit"; else eval "$__ok_previous_exit"; fi' EXIT\n`
        : '';
      writeFileSync(file, `${startup}\n${logout}${finish}\n`, { mode: 0o600 });
      return { args: ['--rcfile', file, '-i'], env, launchIsForegroundJob: false, dispose };
    }
    const originalEnv = env.ENV;
    const restoreEnv =
      originalEnv === undefined ? 'unset ENV' : `export ENV=${shellSingleQuote(originalEnv)}`;
    const profiles = login
      ? `${sourceIfReadable(shellSingleQuote(options.systemProfile ?? '/etc/profile'))}\n${sourceIfReadable('"$HOME/.profile"')}\n`
      : '';
    const source = `if [ -n "\${ENV-}" ]; then eval ". \\"$ENV\\""; fi`;
    writeFileSync(file, `${restoreEnv}\n${profiles}${source}\n${finish}\n`, { mode: 0o600 });
    return { args: ['-i'], env: { ...env, ENV: file }, launchIsForegroundJob: false, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

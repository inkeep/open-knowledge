import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function posixFixturePath(path: string): string {
  if (process.platform !== 'win32') return path;
  const value = path.replaceAll('\\', '/');
  if (/^[a-zA-Z]:\//.test(value)) return `/${value.slice(0, 1).toLowerCase()}${value.slice(2)}`;
  if (value.startsWith('/')) return value;
  throw new Error('POSIX wrapper fixture requires an absolute input path.');
}

function gitBash(): string {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(
    (root): root is string => root !== undefined && root.length > 0,
  );
  const shell = roots.map((root) => join(root, 'Git', 'usr', 'bin', 'bash.exe')).find(existsSync);
  if (shell === undefined)
    throw new Error('POSIX wrapper fixture requires Git for Windows usr/bin/bash.exe.');
  return shell;
}

export function posixFixtureCommand(
  script: string,
  args: readonly string[] = [],
): [string, string[]] {
  if (process.platform !== 'win32') return [script, [...args]];
  return [
    gitBash(),
    [
      '--noprofile',
      '--norc',
      ...(script === '/bin/sh' ? args : [posixFixturePath(script), ...args]),
    ],
  ];
}

export function posixFixtureEnv(env: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return env;
  const nativePath = env.PATH ?? env.Path;
  const shellPath =
    nativePath !== undefined && (nativePath.includes(';') || /^[a-zA-Z]:[\\/]/.test(nativePath))
      ? [
          '/usr/bin',
          '/bin',
          ...nativePath
            .split(';')
            .map((entry) => (/^[a-zA-Z]:[\\/]/.test(entry) ? posixFixturePath(entry) : entry)),
        ].join(':')
      : nativePath;
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: shellPath,
    ...(env.HOME === undefined ? {} : { HOME: posixFixturePath(env.HOME) }),
    ...(env.APP_BUNDLE_DIR === undefined || env.APP_BUNDLE_DIR === ''
      ? {}
      : { APP_BUNDLE_DIR: posixFixturePath(env.APP_BUNDLE_DIR) }),
    TMPDIR: posixFixturePath(scratch),
    MSYS2_ARG_CONV_EXCL: '*',
    MSYS2_ENV_CONV_EXCL: '*',
  };
  delete childEnv.Path;
  delete childEnv.BASH_ENV;
  const exports = ['http_proxy', 'no_proxy'].flatMap((name) => {
    const value = env[name];
    return value !== undefined && env[name.toUpperCase()] !== undefined
      ? [`export ${name}=${shellQuote(value)}`]
      : [];
  });
  if (exports.length > 0) {
    const preload = join(scratch, `wrapper-env-${randomUUID()}.sh`);
    writeFileSync(preload, `${exports.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    childEnv.BASH_ENV = posixFixturePath(preload);
  }
  return childEnv;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function nodeRuntimeFixture(): string {
  const executable = shellQuote(posixFixturePath(process.execPath));
  return process.platform === 'win32'
    ? `#!/bin/sh\ncli=$1\nshift\nexec ${executable} "$(/usr/bin/cygpath -m "$cli")" "$@"\n`
    : `#!/bin/sh\nexec ${executable} "$@"\n`;
}

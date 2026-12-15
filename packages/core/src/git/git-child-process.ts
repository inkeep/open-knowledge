import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter } from 'node:path';
import { boundedErrnoCode } from '../util/cause-code.ts';
import { augmentGitSpawnPath } from './git-spawn-path.ts';

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
  } catch {
    return false;
  }
}

export function scrubbedGitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('GIT_')) delete env[name];
  env.PATH = augmentGitSpawnPath(process.env.PATH, {
    platform: process.platform,
    homeDir: homedir(),
    isDir: isDirectory,
    delimiter,
  });
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

export type GitChildEnd =
  | { readonly kind: 'spawn-error'; readonly error: unknown }
  | { readonly kind: 'signal'; readonly signal: string }
  | { readonly kind: 'exit'; readonly status: number | null };

export function gitFailureCause(end: GitChildEnd): string {
  switch (end.kind) {
    case 'spawn-error':
      return `git-${boundedErrnoCode(end.error) ?? 'spawn-failed'}`;
    case 'signal':
      return `git-signal-${end.signal}`;
    case 'exit':
      return `git-exit-${end.status ?? 'unknown'}`;
  }
}

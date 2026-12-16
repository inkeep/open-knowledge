import { execFileSync } from 'node:child_process';

const GIT_CONFIG_SPAWN_BUDGET_MS = 60_000;

function runFixtureGit(args: readonly string[]): Buffer {
  return execFileSync('git', args, {
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    ),
    stdio: 'pipe',
    timeout: GIT_CONFIG_SPAWN_BUDGET_MS,
    killSignal: 'SIGKILL',
  });
}

export function configureTestGitRepository(repositoryPath: string): void;
export function configureTestGitRepository<T>(
  repositoryPath: string,
  executeGit: (args: readonly string[]) => T,
): T;
export function configureTestGitRepository<T>(
  repositoryPath: string,
  executeGit?: (args: readonly string[]) => T,
): T | undefined {
  let result: T | undefined;
  for (const setting of ['receive.autoGC', 'maintenance.auto']) {
    const command = ['-C', repositoryPath, 'config', '--local', setting, 'false'];
    if (executeGit) {
      result = executeGit(command);
    } else {
      runFixtureGit(command);
    }
  }
  return result;
}

export function isUnsupportedReftableError(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    !('status' in error) ||
    !('stderr' in error) ||
    typeof error.stderr !== 'string'
  )
    return false;
  if (error.status === 129)
    return /^error: unknown option [`']ref-format=reftable'/m.test(error.stderr);
  return (
    error.status === 128 && error.stderr.includes("fatal: unknown ref storage format 'reftable'")
  );
}

function succeeds(args: readonly string[]): boolean {
  try {
    runFixtureGit(args);
    return true;
  } catch {
    return false;
  }
}

export function initTestGitRepository(repositoryPath: string): void {
  if (!succeeds(['-C', repositoryPath, 'rev-parse', '--is-inside-work-tree'])) {
    runFixtureGit(['init', '-q', '--initial-branch=main', repositoryPath]);
  }
  configureTestGitRepository(repositoryPath, runFixtureGit);
  if (succeeds(['-C', repositoryPath, 'rev-parse', '--verify', '-q', 'HEAD'])) return;
  runFixtureGit([
    '-C',
    repositoryPath,
    '-c',
    'user.name=Open Knowledge Test',
    '-c',
    'user.email=test@openknowledge.local',
    'commit',
    '-q',
    '--allow-empty',
    '--no-verify',
    '--no-gpg-sign',
    '-m',
    'Initial commit',
  ]);
}

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { isUnsupportedReftableError } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { resolveTrustedGit, type TrustedGit } from './git-read.ts';

const FIXTURE_GIT_TIMEOUT_MS = 60_000;

const FIXTURE_GLOBAL_CONFIG = `[init]
\tdefaultBranch = main
[commit]
\tgpgsign = false
[tag]
\tgpgsign = false
[protocol "file"]
\tallow = always
[maintenance]
\tauto = false
[gc]
\tauto = 0
[advice]
\tdetachedHead = false
\taddEmbeddedRepo = false
[user]
\tname = Coverage Fixture
\temail = coverage@fixture.invalid
`;

export interface GitFixture {
  readonly base: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  path(...segments: string[]): string;
  git(cwd: string, args: readonly string[]): string;
  write(absPath: string, content: string): void;
  initRepo(
    absPath: string,
    options?: { readonly branch?: string; readonly commit?: boolean },
  ): string;
  commit(repo: string, message: string, files?: Readonly<Record<string, string>>): string;
  trustedGit(): Promise<TrustedGit>;
  productEnv(): NodeJS.ProcessEnv;
  cleanup(): void;
}

export function createGitFixture(prefix = 'ok-git-coverage-'): GitFixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const home = join(base, '.fixture-home');
  mkdirSync(home);
  const globalConfig = join(home, '.gitconfig');
  writeFileSync(globalConfig, FIXTURE_GLOBAL_CONFIG);
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };

  const fixture: GitFixture = {
    base,
    home,
    env,
    path: (...segments) => join(base, ...segments),
    git(cwd, args) {
      return execFileSync('git', ['-C', cwd, ...args], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: FIXTURE_GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      });
    },
    write(absPath, content) {
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, content);
    },
    initRepo(absPath, options = {}) {
      mkdirSync(absPath, { recursive: true });
      fixture.git(absPath, ['init', '-q', '-b', options.branch ?? 'main']);
      if (options.commit ?? true) {
        fixture.commit(absPath, 'initial', { 'README.md': `# ${relative(base, absPath)}\n` });
      }
      return absPath;
    },
    commit(repo, message, files = {}) {
      for (const [rel, content] of Object.entries(files)) fixture.write(join(repo, rel), content);
      fixture.git(repo, ['add', '-A']);
      fixture.git(repo, ['commit', '-q', '--allow-empty', '-m', message]);
      return fixture.git(repo, ['rev-parse', 'HEAD']).trim();
    },
    async trustedGit() {
      const resolution = await resolveTrustedGit({ env: fixture.productEnv() });
      if (resolution.kind !== 'available') {
        throw new Error(`fixture needs a trusted git: ${resolution.reason}`);
      }
      return resolution.git;
    },
    productEnv: () => ({ PATH: process.env.PATH, HOME: home }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
  return fixture;
}

export function gitSupportsReftable(fixture: GitFixture): boolean {
  const probe = fixture.path('.reftable-probe');
  try {
    fixture.git(fixture.base, ['init', '-q', '--ref-format=reftable', probe]);
    return true;
  } catch (error) {
    if (isUnsupportedReftableError(error)) return false;
    throw error;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

export type TreeSnapshot = ReadonlyMap<string, string>;

export function snapshotTree(absDir: string): TreeSnapshot {
  const entries = new Map<string, string>();
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const info = lstatSync(abs, { bigint: true });
      const key = relative(absDir, abs);
      if (info.isDirectory()) {
        entries.set(key, `dir mtime=${info.mtimeNs}`);
        visit(abs);
        continue;
      }
      const digest = info.isFile()
        ? createHash('sha256').update(readFileSync(abs)).digest('hex')
        : 'special';
      entries.set(key, `${digest} size=${info.size} mtime=${info.mtimeNs} ctime=${info.ctimeNs}`);
    }
  };
  if (existsSync(absDir)) visit(absDir);
  return entries;
}

export function installMarkerScript(path: string, marker: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n`, { mode: 0o755 });
}

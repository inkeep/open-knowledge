import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { brainDirOfLockDir } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const IGNORE_WITHOUT_LOCAL = '# kept by hand\ndrafts/\n';
const LOCAL_DIR_PATH = /(^|\/)\.openknowledge\/local\//;

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
}

interface Repository {
  readonly root: string;
  readonly brain: string;
}

async function repositoryWithoutLocalIgnore(
  options: { readonly extra?: Readonly<Record<string, string>> } = {},
): Promise<Repository> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-dir-ignore-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const brain = join(root, 'project');
  await mkdir(join(brain, '.openknowledge'), { recursive: true });
  git(brain, 'init', '-q', '-b', 'main');
  configureTestGitRepository(brain);
  await writeFile(join(brain, '.openknowledge', 'config.yml'), '');
  await writeFile(join(brain, '.openknowledge', '.gitignore'), IGNORE_WITHOUT_LOCAL);
  await writeFile(join(brain, 'note.md'), '# Note\n');
  for (const [path, content] of Object.entries(options.extra ?? {})) {
    await mkdir(dirname(join(brain, path)), { recursive: true });
    await writeFile(join(brain, path), content);
  }
  git(brain, 'add', '-A');
  git(brain, 'commit', '-q', '-m', 'base');
  return { root, brain };
}

async function boot({ root, brain }: Repository): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: brain,
    brainDir: brain,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  hosts.push(host);
  return host;
}

function untrackedUnderLocalDirs(brain: string): string[] {
  return git(brain, 'status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter((line) => LOCAL_DIR_PATH.test(line.slice(3)));
}

test('the folder host keeps its local state directory out of git status when the committed ignore file does not cover it', async () => {
  const repository = await repositoryWithoutLocalIgnore();

  const host = await boot(repository);

  expect(existsSync(join(host.lockDir, 'server.lock'))).toBe(true);
  expect(brainDirOfLockDir(host.lockDir)).toBe(repository.brain);
  expect(untrackedUnderLocalDirs(repository.brain)).toEqual([]);
  expect(await readFile(join(repository.brain, '.openknowledge', '.gitignore'), 'utf8')).toBe(
    IGNORE_WITHOUT_LOCAL,
  );
  expect(git(repository.brain, 'status', '--porcelain', '--', '.openknowledge/.gitignore')).toBe(
    '',
  );
});

test('reopening a brain keeps runtime files outside the repository without creating ignore files', async () => {
  const repository = await repositoryWithoutLocalIgnore();
  const first = await boot(repository);
  await first.opening;
  await first.close();
  expect(existsSync(join(first.lockDir, 'brain.json'))).toBe(true);
  const second = await boot(repository);
  expect(second.lockDir).toBe(first.lockDir);
  expect(existsSync(join(repository.brain, '.openknowledge', 'local'))).toBe(false);

  expect(untrackedUnderLocalDirs(repository.brain)).toEqual([]);
});

test('the folder host leaves an existing ignore file in its local state directory as it was', async () => {
  const existing = 'server.lock\n';
  const repository = await repositoryWithoutLocalIgnore({
    extra: { '.openknowledge/local/.gitignore': existing },
  });

  const host = await boot(repository);

  expect(existsSync(join(host.lockDir, 'server.lock'))).toBe(true);
  expect(await readFile(join(repository.brain, '.openknowledge/local/.gitignore'), 'utf8')).toBe(
    existing,
  );
});

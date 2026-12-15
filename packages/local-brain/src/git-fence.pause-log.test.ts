import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { LocalGitFence } from './git-fence.ts';

interface PauseLog {
  readonly level: 'info' | 'warn';
  readonly reasons: readonly string[];
}

const pauseLogs = vi.hoisted((): PauseLog[] => []);

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    getLogger: (name: string) => {
      const logger = server.getLogger(name);
      if (name !== 'local-git-fence') return logger;
      const record =
        (level: PauseLog['level']) =>
        (data: { readonly outcome?: string; readonly reasons?: readonly string[] }) => {
          if (data.outcome === 'branch-lock-paused')
            pauseLogs.push({ level, reasons: data.reasons ?? [] });
        };
      return Object.assign(Object.create(logger), { info: record('info'), warn: record('warn') });
    },
  };
});

let base: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

async function repository(path: string): Promise<string> {
  await mkdir(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  configureTestGitRepository(path);
  await writeFile(join(path, 'note.md'), 'note\n');
  git(path, 'add', 'note.md');
  git(path, 'commit', '-q', '-m', 'main');
  return path;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'ok-fence-pause-log-'));
  pauseLogs.length = 0;
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

test('a second repository joining a pause logs the new cause once', async () => {
  const folder = await repository(join(base, 'brain'));
  const nested = await repository(join(folder, 'notes'));
  const fence = new LocalGitFence(folder, { settleMs: 0 });
  fence.learnNestedRoot('notes');
  expect(fence.observe().kind).toBe('steady');

  git(folder, 'checkout', '-q', '-b', 'other');
  expect(fence.observe().kind).toBe('busy');
  expect(pauseLogs).toEqual([
    { level: 'warn', reasons: ['mismatch@.:refs/heads/main:refs/heads/other'] },
  ]);

  git(nested, 'checkout', '-q', '-b', 'other');
  expect(fence.observe().kind).toBe('busy');
  fence.observe();
  expect(pauseLogs).toEqual([
    { level: 'warn', reasons: ['mismatch@.:refs/heads/main:refs/heads/other'] },
    {
      level: 'warn',
      reasons: [
        'mismatch@.:refs/heads/main:refs/heads/other',
        'mismatch@notes:refs/heads/main:refs/heads/other',
      ],
    },
  ]);
});

test('a lock that comes and goes during a lasting pause logs nothing more', async () => {
  const folder = await repository(join(base, 'brain'));
  const fence = new LocalGitFence(folder, { settleMs: 0 });
  expect(fence.observe().kind).toBe('steady');

  await writeFile(join(folder, '.git', 'MERGE_HEAD'), 'deadbeef\n');
  expect(fence.observe().kind).toBe('busy');
  await writeFile(join(folder, '.git', 'index.lock'), '');
  expect(fence.observe().kind).toBe('busy');
  await rm(join(folder, '.git', 'index.lock'));
  expect(fence.observe().kind).toBe('busy');
  expect(pauseLogs).toEqual([{ level: 'warn', reasons: ['MERGE_HEAD'] }]);
});

test('a pause on a lock that clears by itself logs again when a lasting cause joins it', async () => {
  const folder = await repository(join(base, 'brain'));
  const fence = new LocalGitFence(folder, { settleMs: 0 });
  expect(fence.observe().kind).toBe('steady');

  await writeFile(join(folder, '.git', 'index.lock'), '');
  expect(fence.observe().kind).toBe('busy');
  await writeFile(join(folder, '.git', 'MERGE_HEAD'), 'deadbeef\n');
  expect(fence.observe().kind).toBe('busy');
  expect(pauseLogs).toEqual([
    { level: 'info', reasons: ['index.lock'] },
    { level: 'warn', reasons: ['MERGE_HEAD', 'index.lock'] },
  ]);
});

test('a saved lock that cannot be read logs its pause once', async () => {
  const folder = await repository(join(base, 'brain'));
  const fence = new LocalGitFence(folder, {
    settleMs: 0,
    store: { load: async () => 'not json', save: async () => undefined },
  });
  await fence.load();

  expect(fence.observe().kind).toBe('busy');
  expect(fence.observe().kind).toBe('busy');
  expect(pauseLogs).toEqual([{ level: 'warn', reasons: ['lock-unreadable@.'] }]);
});

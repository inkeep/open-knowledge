import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { LocalGitFence } from './git-fence.ts';

let base: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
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
  base = await mkdtemp(join(tmpdir(), 'ok-pause-label-'));
});

afterEach(async () => {
  await chmod(join(base, 'repo', '.git', 'HEAD'), 0o644).catch(() => undefined);
  await rm(base, { recursive: true, force: true });
});

describe('a pause reason', () => {
  test('names a nested repository whose path holds a colon, with its real branches', async () => {
    const folder = await repository(join(base, 'brain'));
    const nested = await repository(join(folder, 'notes:2024'));
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    fence.learnNestedRoot('notes:2024');
    expect(fence.observe().kind).toBe('steady');

    git(nested, 'checkout', '-q', '-b', 'other');
    expect(fence.observe().kind).toBe('busy');
    expect(fence.pausedFolder()?.hold.description).toBe(
      'the repository at notes:2024 is on other but folder sync is locked to main; check out main to resume',
    );
    expect(fence.folderSync()).toMatchObject({
      kind: 'paused',
      pauses: [
        { kind: 'mismatch', path: 'notes:2024', lockedBranch: 'main', checkedOutBranch: 'other' },
      ],
    });
  });

  test.skipIf(process.getuid?.() === 0)(
    'for a brain below its repository root whose HEAD cannot be read names the brain folder, never ..',
    async () => {
      const repo = await repository(join(base, 'repo'));
      const folder = join(repo, 'docs');
      await mkdir(folder);
      const fence = new LocalGitFence(folder, { settleMs: 0 });
      expect(fence.observe().kind).toBe('steady');

      await chmod(join(repo, '.git', 'HEAD'), 0o000);
      const observed = fence.observe();
      expect(observed.kind).toBe('busy');
      const sync = fence.folderSync();
      expect(sync.kind).toBe('paused');
      expect(sync.kind === 'paused' ? sync.pauses.map(({ path }) => path) : []).toEqual(['']);
      expect(fence.pausedFolder()?.hold.description).toMatch(/^the Git metadata of this folder /);
    },
  );
});

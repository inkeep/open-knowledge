import { execSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { initTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  branchLockPaused,
  createInspectableServer,
  createTestClient,
  pollUntil,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@test.local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@test.local',
    },
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

const LEAK_ON_MAIN = '# Leak\n\nOn main.\n';
const OTHER_ON_MAIN = '# Other\n\nOn main.\n';

describe('checkout of a branch where a document is a link into private state', () => {
  test.runIf(process.platform !== 'win32')(
    'pauses folder sync, keeps the open document from the locked branch and makes no link into private state',
    async () => {
      const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-branch-switch-private-')));
      cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
      git(contentDir, 'init --initial-branch=main');
      initTestGitRepository(contentDir);
      git(contentDir, 'config user.name test');
      git(contentDir, 'config user.email test@test.local');
      mkdirSync(join(contentDir, '.ok', 'local'), { recursive: true });
      writeFileSync(join(contentDir, '.ok', 'local', 'secret.md'), '# Secret\n\nPRIVATE-BYTES\n');
      writeFileSync(join(contentDir, 'leak.md'), LEAK_ON_MAIN, 'utf-8');
      writeFileSync(join(contentDir, 'other.md'), OTHER_ON_MAIN, 'utf-8');
      git(contentDir, 'add leak.md other.md');
      git(contentDir, 'commit -m main');
      git(contentDir, 'checkout -b feature');
      git(contentDir, 'rm -q leak.md');
      symlinkSync('.ok/local/secret.md', join(contentDir, 'leak.md'));
      writeFileSync(join(contentDir, 'other.md'), '# Other\n\nOn feature.\n', 'utf-8');
      git(contentDir, 'add leak.md other.md');
      git(contentDir, 'commit -m feature');
      git(contentDir, 'checkout main');

      const server = await createInspectableServer({
        contentDir,
        keepContentDir: true,
      });
      cleanups.push(() => server.shutdown());

      const leak = await createTestClient(server.port, 'leak.md');
      cleanups.push(() => leak.cleanup());
      const other = await createTestClient(server.port, 'other.md');
      cleanups.push(() => other.cleanup());
      await pollUntil(() => leak.ytext.toString().includes('On main.'), 10_000, 50);
      await pollUntil(() => other.ytext.toString().includes('On main.'), 10_000, 50);

      git(contentDir, 'checkout feature');
      await pollUntil(
        () => branchLockPaused(server),
        20_000,
        50,
        'folder sync to pause for the other branch',
      );

      const serverText = (documentPath: string): string =>
        server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
      const pass = await server.localBrain.files.reconcile();
      expect(pass.heldNames).toBeUndefined();
      expect(server.localBrain.storage.docRegistry.listSymlinks()).toEqual([]);
      expect(serverText('leak.md')).toBe(LEAK_ON_MAIN);
      expect(serverText('other.md')).toBe(OTHER_ON_MAIN);
      expect(leak.ytext.toString()).toBe(LEAK_ON_MAIN);
      expect(lstatSync(join(contentDir, 'leak.md')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(contentDir, 'other.md'), 'utf-8')).toBe('# Other\n\nOn feature.\n');

      git(contentDir, 'checkout main');
      await pollUntil(
        async () => !(await branchLockPaused(server)),
        20_000,
        50,
        'folder sync to resume on the locked branch',
      );
      const resumed = await server.localBrain.files.reconcileSettled();
      expect(resumed.fenced).toBeUndefined();

      expect(server.localBrain.storage.docRegistry.listSymlinks()).toEqual([]);
      expect(serverText('leak.md')).toBe(LEAK_ON_MAIN);
      expect(serverText('other.md')).toBe(OTHER_ON_MAIN);
      expect(readFileSync(join(contentDir, 'leak.md'), 'utf-8')).toBe(LEAK_ON_MAIN);
      expect(leak.ytext.toString()).not.toContain('PRIVATE-BYTES');
    },
    45_000,
  );
});

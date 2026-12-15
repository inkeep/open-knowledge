import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { initTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  branchLockPaused,
  createInspectableServer,
  createPublicationHold,
  createTestClient,
  pollUntil,
  recheckLocalFiles,
} from './test-harness';

const cleanups: Array<() => Promise<void> | void> = [];
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, args: string): void {
  execSync(`git ${args}`, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@test.local',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@test.local',
    },
    stdio: 'ignore',
  });
}

const FEATURE_NOTES = '# Notes\n\nShared line on feature.\n\nTail.\n';
const TYPED_NOTES = '# Notes\n\nShared line on main, typed here.\n\nTail.\n';

describe('typing while the folder is checked out on another branch', () => {
  test('unpublished typing in the block the other branch changed stays in the brain off that branch and reaches the folder with its own', async (ctx) => {
    if (process.platform === 'win32') ctx.skip('Not run on Windows.');
    const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-branch-switch-park-')));
    cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
    initTestGitRepository(contentDir);
    const notes = join(contentDir, 'notes.md');
    writeFileSync(notes, '# Notes\n\nShared line on main.\n\nTail.\n');
    git(contentDir, 'add notes.md');
    git(contentDir, 'commit -m main');
    git(contentDir, 'checkout -b feature');
    writeFileSync(notes, FEATURE_NOTES);
    git(contentDir, 'commit -am feature');
    git(contentDir, 'checkout main');

    const server = await createInspectableServer({
      contentDir,
      keepContentDir: true,
      ...publication.options,
    });
    cleanups.push(() => server.shutdown());
    publication.hold('notes.md');
    const client = await createTestClient(server.port, 'notes.md', { skipInvariantWatcher: true });
    cleanups.push(() => client.cleanup());
    await pollUntil(() => client.ytext.toString().includes('on main.'), 10_000, 25, 'the load');
    const liveText = () =>
      server.hocuspocus.documents.get('notes.md')?.getText('source').toString() ?? '';
    client.doc.transact(() => {
      const at = client.ytext.toString().indexOf('Shared line on main.');
      client.ytext.delete(at, 'Shared line on main.'.length);
      client.ytext.insert(at, 'Shared line on main, typed here.');
    });
    await pollUntil(() => liveText().includes('typed here'), 10_000, 25, 'the typing');
    if (server.hocuspocus.debouncer.isDebounced('onStoreDocument-notes.md'))
      await server.hocuspocus.debouncer.executeNow('onStoreDocument-notes.md');

    git(contentDir, 'checkout feature');
    await pollUntil(
      () => branchLockPaused(server),
      20_000,
      25,
      'folder sync to pause for the other branch',
    );
    publication.release();
    await recheckLocalFiles(server);

    expect(liveText()).toBe(TYPED_NOTES);
    expect(readFileSync(notes, 'utf-8')).toBe(FEATURE_NOTES);
    expect(
      server.hocuspocus.documents.get('notes.md')?.getMap('lifecycle').get('status'),
    ).toBeUndefined();

    git(contentDir, 'checkout main');
    await pollUntil(
      () => readFileSync(notes, 'utf-8').includes('typed here'),
      20_000,
      25,
      'the typing to reach the main branch file',
    );

    expect(liveText()).toBe(TYPED_NOTES);
    expect(readFileSync(notes, 'utf-8')).toBe(TYPED_NOTES);
    await pollUntil(
      async () => !(await branchLockPaused(server)),
      10_000,
      25,
      'folder sync to resume on the locked branch',
    );
    await pollUntil(() => client.ytext.toString() === liveText(), 10_000, 25, 'the client');
  }, 60_000);
});

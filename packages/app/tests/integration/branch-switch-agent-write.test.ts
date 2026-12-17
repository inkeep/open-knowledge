import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { initTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import {
  agentWriteMdRequest,
  branchLockPaused,
  createInspectableServer,
  createPublicationHold,
  createTestClient,
  fetchDocumentContent,
  type InspectableServer,
  pollUntil,
  recheckLocalFiles,
} from './test-harness';

const AGENT_ID = 'branch-switch-probe';

const cleanups: Array<() => Promise<void> | void> = [];
const publication = createPublicationHold();

afterEach(async () => {
  publication.release();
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

async function bootOnMainWithFeatureBranch(): Promise<{
  contentDir: string;
  server: InspectableServer;
}> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-branch-switch-agent-write-')));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  git(contentDir, 'init --initial-branch=main');
  initTestGitRepository(contentDir);
  git(contentDir, 'config user.name test');
  git(contentDir, 'config user.email test@test.local');
  writeFileSync(join(contentDir, 'notes.md'), '# Notes\n\nOn main.\n', 'utf-8');
  writeFileSync(join(contentDir, 'other.md'), '# Other\n\nOn main.\n', 'utf-8');
  git(contentDir, 'add notes.md other.md');
  git(contentDir, 'commit -m main');
  git(contentDir, 'checkout -b feature');
  writeFileSync(join(contentDir, 'notes.md'), '# Notes\n\nOn feature.\n', 'utf-8');
  writeFileSync(join(contentDir, 'other.md'), '# Other\n\nOn feature.\n', 'utf-8');
  git(contentDir, 'add notes.md other.md');
  git(contentDir, 'commit -m feature');
  git(contentDir, 'checkout main');

  const server = await createInspectableServer({
    contentDir,
    keepContentDir: true,
    ...publication.options,
  });
  cleanups.push(() => server.shutdown());

  for (const documentPath of ['notes.md', 'other.md']) {
    const client = await createTestClient(server.port, documentPath, {
      skipInvariantWatcher: true,
    });
    cleanups.push(() => client.cleanup());
    await pollUntil(() => client.ytext.toString().includes('On main.'), 15_000, 50);
  }
  return { contentDir, server };
}

function readNotes(contentDir: string): string {
  return readFileSync(join(contentDir, 'notes.md'), 'utf-8');
}

async function servedText(server: InspectableServer, path: string): Promise<string> {
  const res = await fetchDocumentContent(server.port, path);
  expect(res.status).toBe(200);
  return ((await res.json()) as { content: string }).content;
}

describe('agent writes during a git branch switch', () => {
  test('an unpublished write stays in the brain while the folder is on another branch and reaches the folder with its branch', async (ctx) => {
    if (process.platform === 'win32') ctx.skip('Not run on Windows.');
    const { contentDir, server } = await bootOnMainWithFeatureBranch();
    publication.hold('notes.md');

    const write = await agentWriteMdRequest(server.port, {
      documentPath: 'notes.md',
      markdown: 'Appended on main.\n',
      position: 'append',
      agentId: AGENT_ID,
    });
    expect(write.status).toBe(200);
    await pollUntil(
      async () => (await servedText(server, 'notes.md')).includes('Appended on main.'),
      10_000,
      50,
      'the agent write to be served',
    );
    expect(readNotes(contentDir)).toBe('# Notes\n\nOn main.\n');

    git(contentDir, 'checkout feature');
    await pollUntil(
      () => branchLockPaused(server),
      20_000,
      50,
      'folder sync to pause for the other branch',
    );
    publication.release();
    await recheckLocalFiles(server);

    expect(await servedText(server, 'notes.md')).toContain('Appended on main.');
    expect(await servedText(server, 'notes.md')).not.toContain('On feature.');
    expect(await servedText(server, 'other.md')).toBe('# Other\n\nOn main.\n');
    expect(readNotes(contentDir)).toBe('# Notes\n\nOn feature.\n');

    git(contentDir, 'checkout main');
    await pollUntil(
      () => readNotes(contentDir).includes('Appended on main.'),
      20_000,
      50,
      'the write to reach the main branch file',
    );

    const restored = await servedText(server, 'notes.md');
    expect(restored).toContain('On main.');
    expect(restored).not.toContain('On feature.');
    expect(readNotes(contentDir)).toBe(restored);
    expect(await branchLockPaused(server)).toBe(false);
  }, 90_000);
});

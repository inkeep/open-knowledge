import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { LocalGitFence, nestedRepositoryRoot } from './git-fence.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const POLL_DEADLINE_MS = 15_000;

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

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

async function open(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
  });
  return runtime;
}

type Pass = Awaited<ReturnType<LocalBrainRuntime['files']['reconcile']>>;

async function reconcileUntil(
  active: LocalBrainRuntime,
  done: (pass: Pass) => boolean,
  what: string,
): Promise<Pass> {
  const deadline = Date.now() + POLL_DEADLINE_MS;
  for (;;) {
    const pass = await active.files.reconcile();
    if (done(pass)) return pass;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

const synced = (active: LocalBrainRuntime) =>
  reconcileUntil(active, (pass) => pass.fenced === undefined, 'folder sync to run');

async function writeThroughApp(
  active: LocalBrainRuntime,
  documentName: DocumentPath,
  content: string,
): Promise<void> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName,
  } as unknown as LoadPayload);
  try {
    await active.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'nested' },
      documentName,
      attribution: { actor: 'agent-nested', session: 'nested', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, content);
      },
    });
  } finally {
    document.destroy();
  }
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-nested-repository-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-nested-repository-state-'));
  errors.length = 0;
  git(folder, 'init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'note\n');
  git(folder, 'add', 'note.md');
  git(folder, 'commit', '-q', '-m', 'main');
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function nestedRepository(): Promise<string> {
  const sub = join(folder, 'sub');
  await mkdir(sub);
  git(sub, 'init', '-q', '-b', 'main');
  configureTestGitRepository(sub);
  await writeFile(join(sub, 'page.md'), 'sub main\n');
  git(sub, 'add', 'page.md');
  git(sub, 'commit', '-q', '-m', 'sub');
  return sub;
}

describe('a nested repository whose Git metadata cannot be read', () => {
  test('stays paused across observations, names its own path, and takes no app edit into the folder', async () => {
    const active = await open();
    await synced(active);
    await writeFile(join(folder, 'sub-note.md'), 'sub note\n');
    await synced(active);

    const sub = await nestedRepository();
    await rm(join(sub, '.git', 'HEAD'));
    const paused = await reconcileUntil(
      active,
      (pass) => pass.fenced?.reasons.some((label) => label.startsWith('unreadable@')) === true,
      'a pause for the unreadable repository',
    );
    expect(paused.fenced?.reasons).toEqual(['unreadable@sub:metadata-malformed']);

    for (let observation = 0; observation < 4; observation++) {
      expect((await active.files.reconcile()).fenced?.reasons).toEqual([
        'unreadable@sub:metadata-malformed',
      ]);
    }

    await writeThroughApp(active, storedDocumentPath('note.md'), 'app edit\n');
    const held = await active.files.reconcile();
    expect(held.fenced?.reasons).toEqual(['unreadable@sub:metadata-malformed']);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('note\n');
    expect(errors).toEqual([]);
  });
});

describe('a learned nested repository without a HEAD', () => {
  test('keeps the folder busy on every observation, with its own path in the reason', async () => {
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    expect(fence.observe().kind).toBe('steady');
    const sub = await nestedRepository();
    await rm(join(sub, '.git', 'HEAD'));
    expect(fence.learnNestedRoot('sub')).toBe(true);

    for (let observation = 0; observation < 4; observation++)
      expect(fence.observe()).toEqual({
        kind: 'busy',
        reasons: ['unreadable@sub:metadata-malformed'],
      });
  });
});

describe('a learned nested .git file whose gitdir is gone', () => {
  test('keeps the folder paused on every observation, with its own path in the reason', async () => {
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    expect(fence.observe().kind).toBe('steady');
    await mkdir(join(folder, 'sub'));
    await writeFile(join(folder, 'sub', '.git'), 'gitdir: ../missing-worktree-state\n');
    expect(fence.learnNestedRoot('sub')).toBe(true);

    const looks = Array.from({ length: 4 }, () => ({
      observed: fence.observe(),
      paused: fence.pauseReasons().length > 0,
    }));
    expect(looks).toEqual(
      Array.from({ length: 4 }, () => ({
        observed: { kind: 'busy', reasons: ['unreadable@sub:metadata-malformed'] },
        paused: true,
      })),
    );
    expect(fence.learnNestedRoot('sub')).toBe(false);
  });
});

describe('learning a nested repository from the watcher', () => {
  test('reads a path under a nested .git as that repository', () => {
    expect(nestedRepositoryRoot('sub/.git/HEAD')).toBe('sub');
    expect(nestedRepositoryRoot('a/b/.git')).toBe('a/b');
    expect(nestedRepositoryRoot('.git/HEAD')).toBeUndefined();
    expect(nestedRepositoryRoot('sub/page.md')).toBeUndefined();
  });

  test('a repository created after open is locked once its first commit is seen', async () => {
    const active = await open();
    await synced(active);
    expect(
      active.gitFence.currentLock().policy?.associations.map(({ coverageRoot }) => coverageRoot),
    ).toEqual(['']);

    const sub = await nestedRepository();
    expect(existsSync(join(sub, '.git'))).toBe(true);
    await reconcileUntil(
      active,
      () =>
        active.gitFence
          .currentLock()
          .policy?.associations.some(({ coverageRoot }) => coverageRoot === 'sub') === true,
      'the nested repository to be locked',
    );
    git(sub, 'checkout', '-q', '-b', 'other');
    await reconcileUntil(
      active,
      (pass) => pass.fenced?.reasons.some((label) => label.startsWith('mismatch@sub:')) === true,
      'a pause on the nested repository',
    );
  });
});

describe('switching repositories that are on different branches', () => {
  test('changes nothing when a repository moved off the branch the switch was confirmed with', async () => {
    const sub = await nestedRepository();
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    fence.learnNestedRoot('sub');
    expect(fence.observe().kind).toBe('steady');
    git(folder, 'checkout', '-q', '-b', 'feature');
    git(sub, 'checkout', '-q', '-b', 'draft');
    expect(fence.observe().kind).toBe('busy');
    const confirmed = [
      { path: '', branch: 'feature' },
      { path: 'sub', branch: 'draft' },
    ];

    git(folder, 'checkout', '-q', '-b', 'other');
    const lockBefore = fence.currentLock();
    expect(fence.switchToCheckedOut({ repositories: confirmed })).toMatchObject({
      kind: 'not-checked-out',
      branch: 'feature',
    });
    expect(fence.currentLock()).toEqual(lockBefore);

    git(folder, 'checkout', '-q', 'feature');
    expect(fence.switchToCheckedOut({ repositories: confirmed }).kind).toBe('switched');
    expect(
      fence
        .currentLock()
        .policy?.associations.map(({ coverageRoot, branchRef }) => [coverageRoot, branchRef])
        .sort(),
    ).toEqual([
      ['', 'refs/heads/feature'],
      ['sub', 'refs/heads/draft'],
    ]);
  });
});

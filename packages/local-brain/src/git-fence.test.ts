import { execFileSync } from 'node:child_process';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { ATOMIC_TEMP_INFIX } from '@inkeep/openknowledge-core/server';
import { getMetrics } from '@inkeep/openknowledge-server';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { publicationArtifactPrefix } from '../../daemon/src/publication-artifact.test-helper.ts';
import { LocalFileSync, LocalFileSyncClosedError } from './file-sync.ts';
import { LocalGitFence } from './git-fence.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';
import type { PublicationPath } from './publication-path.test-helper.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

interface PublishInterrupt {
  readonly target?: string;
  readonly source?: 'stage' | 'capture';
  readonly link?: boolean;
  readonly next?: PublishInterrupt;
  readonly reached?: (nlink: number) => void;
}

const race = vi.hoisted(() => ({
  armed: undefined as
    | {
        readonly when:
          | 'writing'
          | 'capturing'
          | 'published'
          | 'placing'
          | 'removed'
          | 'linked'
          | 'swapping'
          | 'swapped'
          | 'page-linked';
        readonly run: () => void;
        readonly target?: string;
      }
    | undefined,
  path: 'platform' as PublicationPath,
  interrupt: undefined as PublishInterrupt | undefined,
  recoveryInterrupt: 0,
  recoveryArtifact: '',
  stagePath: undefined as string | undefined,
  finishOnArtifact: undefined as string | undefined,
  finishDuringProof: false,
  alsoRemove: undefined as string | undefined,
  proofReads: 0,
  afterProofRead: undefined as (() => Promise<void>) | undefined,
  publicationTarget: 'note.md',
}));

vi.mock('@inkeep/openknowledge-daemon', async (importOriginal) => {
  const { forcingPublicationPath } = await import('./publication-path.test-helper.ts');
  return forcingPublicationPath(
    await importOriginal<typeof import('@inkeep/openknowledge-daemon')>(),
    () => race.path,
  );
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    link: async (...args: Parameters<typeof fs.link>) => {
      await fs.link(...args);
      const armed = race.armed;
      if (armed?.when === 'linked' && basename(String(args[1])) === 'moved.png') {
        race.armed = undefined;
        armed.run();
      }
    },
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      const armed = race.armed;
      if (armed?.when === 'placing' && basename(String(args[0])) === armed.target) {
        race.armed = undefined;
        armed.run();
      }
      if (new Error().stack?.includes('ownedPublicationAlias') === true) race.proofReads += 1;
      if (
        race.finishOnArtifact !== undefined &&
        String(args[0]) === race.finishOnArtifact &&
        new Error().stack?.includes('ownedPublicationAlias') === true
      ) {
        race.finishOnArtifact = undefined;
        await fs.unlink(String(args[0]));
        const alsoRemove = race.alsoRemove;
        race.alsoRemove = undefined;
        if (alsoRemove !== undefined) await fs.unlink(alsoRemove);
      }
      const afterProofRead = race.afterProofRead;
      if (
        afterProofRead !== undefined &&
        new Error().stack?.includes('ownedPublicationAlias') === true
      ) {
        race.afterProofRead = undefined;
        const entry = await fs.lstat(...args);
        await afterProofRead();
        return entry;
      }
      return fs.lstat(...args);
    },
  };
});

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const nodeFs = await import('node:fs');
  return {
    ...server,
    tracedWriteFile: async (...args: Parameters<typeof server.tracedWriteFile>) => {
      const [path] = args;
      const armed = race.armed;
      if (
        armed?.when === 'writing' &&
        basename(String(path)).startsWith(
          publicationArtifactPrefix(race.publicationTarget, 'draft'),
        )
      ) {
        race.armed = undefined;
        armed.run();
      }
      await server.tracedWriteFile(...args);
    },
    tracedRm: async (...args: Parameters<typeof server.tracedRm>) => {
      const [path] = args;
      if (race.recoveryInterrupt > 0 && basename(String(path)).startsWith(race.recoveryArtifact)) {
        race.recoveryInterrupt -= 1;
        throw Object.assign(new Error('recovery interrupted for the test'), { code: 'EACCES' });
      }
      await server.tracedRm(...args);
      const armed = race.armed;
      if (armed?.when === 'removed' && basename(String(path)) === 'pic.png') {
        race.armed = undefined;
        armed.run();
      }
    },
    tracedRename: async (...args: Parameters<typeof server.tracedRename>) => {
      const [from, to] = args;
      const armed = race.armed;
      const interrupt = race.interrupt;
      if (
        interrupt !== undefined &&
        basename(String(to)) === (interrupt.target ?? 'note.md') &&
        basename(String(from)).startsWith(
          publicationArtifactPrefix(interrupt.target ?? 'note.md', interrupt.source ?? 'stage'),
        )
      ) {
        race.interrupt = interrupt.next;
        if (interrupt.link === false) throw new Error('publication interrupted for the test');
        race.stagePath = String(from);
        if (race.finishDuringProof) race.finishOnArtifact = String(from);
        nodeFs.linkSync(String(from), String(to));
        interrupt.reached?.(Number(nodeFs.statSync(String(to), { bigint: true }).nlink));
        throw new Error('publication interrupted for the test');
      }
      if (armed?.when === 'capturing' && basename(String(from)) === race.publicationTarget) {
        race.armed = undefined;
        armed.run();
      }
      await server.tracedRename(...args);
      if (armed?.when === 'removed' && basename(String(from)) === 'pic.png') {
        race.armed = undefined;
        armed.run();
      }
      if (armed?.when === 'published' && basename(String(to)) === race.publicationTarget) {
        race.armed = undefined;
        armed.run();
      }
    },
    tracedLink: async (...args: Parameters<typeof server.tracedLink>) => {
      const [existing] = args;
      await server.tracedLink(...args);
      const armed = race.armed;
      if (armed?.when === 'page-linked' && basename(String(existing)) === race.publicationTarget) {
        race.armed = undefined;
        armed.run();
      }
    },
    tracedExchange: async (...args: Parameters<typeof server.tracedExchange>) => {
      const [, to] = args;
      const armed = race.armed;
      if (armed?.when === 'swapping' && basename(String(to)) === race.publicationTarget) {
        race.armed = undefined;
        armed.run();
      }
      const swapped = await server.tracedExchange(...args);
      if (armed?.when === 'swapped' && basename(String(to)) === race.publicationTarget) {
        race.armed = undefined;
        armed.run();
      }
      return swapped;
    },
  };
});

const swapping = process.platform !== 'win32';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

function git(...args: string[]): string {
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
      cwd: folder,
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

async function commitOn(branch: string, from: string, content: string): Promise<void> {
  git('checkout', '-q', '-B', branch, from);
  await writeFile(join(folder, 'note.md'), content);
  git('commit', '-q', '-am', branch);
}

async function open(at = folder): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder: at,
    projectDir: at,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
  });
  return runtime;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-git-fence-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-git-fence-state-'));
  errors.length = 0;
  race.armed = undefined;
  race.interrupt = undefined;
  race.recoveryInterrupt = 0;
  race.recoveryArtifact = publicationArtifactPrefix('note.md', 'stage');
  race.stagePath = undefined;
  race.finishOnArtifact = undefined;
  race.finishDuringProof = false;
  race.alsoRemove = undefined;
  race.proofReads = 0;
  race.afterProofRead = undefined;
  race.publicationTarget = 'note.md';
  race.path = 'platform';
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'one\n\ntwo\n\nthree\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'base');
  await commitOn('feature', 'main', 'feature one\n\ntwo\n\nthree\n');
  git('checkout', '-q', 'main');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function writeThroughApp(
  active: LocalBrainRuntime,
  content: string,
  documentName: DocumentPath = storedDocumentPath('note.md'),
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
      origin: { source: 'agent', agentId: 'git-fence' },
      documentName,
      attribution: { actor: 'agent-git-fence', session: 'fence', summary: undefined },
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

async function canonicalText(
  active: LocalBrainRuntime,
  documentName: DocumentPath = storedDocumentPath('note.md'),
): Promise<string> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  try {
    await active.storage.collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName,
    } as unknown as LoadPayload);
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

async function noteStatus(active: LocalBrainRuntime): Promise<string> {
  const id = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  if (id === undefined) throw new Error('note is not in the catalog');
  return (await LocalProjectionJournal.status(active.project.db, active.project.bindingId, id))
    .state;
}

async function statusOf(active: LocalBrainRuntime, id: string): Promise<string> {
  return (await LocalProjectionJournal.status(active.project.db, active.project.bindingId, id))
    .state;
}

async function twinBranch(): Promise<void> {
  git('checkout', '-q', '-B', 'twin', 'main');
  await writeFile(join(folder, 'other.md'), 'other\n');
  git('add', 'other.md');
  git('commit', '-q', '-m', 'twin');
  git('checkout', '-q', 'main');
}

const attribution = { actor: 'user', session: 'editor', summary: undefined };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
async function custodyPaths(active: LocalBrainRuntime): Promise<string[]> {
  return (await custodyRows(active)).map(([path]) => path);
}

async function custodyRows(active: LocalBrainRuntime): Promise<string[][]> {
  return (
    await active.project.db.query<{ rel_path: string; asset_id: string }>(
      'SELECT rel_path, asset_id FROM asset_custody ORDER BY rel_path',
    )
  ).rows.map((row) => [row.rel_path, row.asset_id]);
}

const has = (path: string, directory = false): boolean =>
  statSync(join(folder, path), { throwIfNoEntry: false })?.isDirectory() === directory;

async function pictureOnBoth(branch: string): Promise<void> {
  await writeFile(join(folder, 'pic.png'), PNG);
  git('add', 'pic.png');
  git('commit', '-q', '-m', 'pic');
  git('checkout', '-q', '-B', branch, 'main');
  await writeFile(join(folder, 'other.md'), 'other\n');
  git('add', 'other.md');
  git('commit', '-q', '-m', branch);
  git('checkout', '-q', 'main');
}
const disk = (): Promise<string> => readFile(join(folder, 'note.md'), 'utf8');
const worktreeChanges = (): string =>
  git('status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('?? .openknowledge/'))
    .join('\n');

async function operationInProgressHolds(): Promise<void> {
  const active = await open();
  await commitOn('main', 'main', 'main one\n\ntwo\n\nthree\n');
  await active.files.reconcile();
  expect(() => git('merge', '-q', 'feature')).toThrow();
  const conflicted = await disk();

  await writeThroughApp(active, 'main one\n\ntwo\n\nthree edited\n');
  const busy = await active.files.reconcile();
  expect(busy.fenced?.reasons).toContain('MERGE_HEAD');
  expect(await disk()).toBe(conflicted);
  expect(await canonicalText(active)).toBe('main one\n\ntwo\n\nthree edited\n');
  await expect(active.files.withFilesSettled(async () => undefined)).rejects.toThrow(
    /Git operation/,
  );
  await expect(active.files.unsettledReason()).resolves.toBe('git-operation');

  git('merge', '--abort');
  expect((await active.files.reconcileSettled()).fenced).toBeUndefined();
  expect(await disk()).toBe('main one\n\ntwo\n\nthree edited\n');
  await expect(active.files.unsettledReason()).resolves.toBeUndefined();
  expect(await noteStatus(active)).toBe('settled');
  expect(errors).toEqual([]);
}

const MAIN_NOTE = 'one\n\ntwo\n\nthree\n';
const FEATURE_NOTE = 'feature one\n\ntwo\n\nthree\n';
const DRAFT_NOTE = 'draft one\n\ntwo\n\nthree\n';
const POLL_DEADLINE_MS = 15_000;

async function reconcileUntil(
  active: LocalBrainRuntime,
  done: (pass: Awaited<ReturnType<LocalBrainRuntime['files']['reconcile']>>) => boolean,
  what: string,
): Promise<Awaited<ReturnType<LocalBrainRuntime['files']['reconcile']>>> {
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

async function reconcileUntilChecked(active: LocalBrainRuntime, name: DocumentPath): Promise<void> {
  const deadline = Date.now() + POLL_DEADLINE_MS;
  while ((await active.files.recheckDocuments([name])).checked === 0) {
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for a targeted refresh of ${name}`);
    await sleep(25);
  }
}

const pausedFor = (active: LocalBrainRuntime, reason: string) =>
  reconcileUntil(
    active,
    (pass) => pass.fenced?.reasons.some((label) => label.startsWith(reason)) === true,
    `a pause for ${reason}`,
  );

async function pausedOnFeature(): Promise<LocalBrainRuntime> {
  const active = await open();
  await synced(active);
  git('checkout', '-q', 'feature');
  await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/feature');
  return active;
}

async function checkoutBeforePublication(
  path: PublicationPath,
  when: 'capturing' | 'swapping' | 'page-linked',
  onReturn: 'held' | 'lands' = 'held',
): Promise<void> {
  race.path = path;
  const active = await open();
  await synced(active);
  race.armed = { when, run: () => git('checkout', '-q', 'feature') };
  await writeThroughApp(active, DRAFT_NOTE);
  await active.files.reconcile();
  expect(race.armed).toBeUndefined();
  expect(await noteStatus(active)).not.toBe('settled');

  await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/feature');
  expect(await readFile(join(folder, 'note.md'), 'utf8').catch(() => null)).not.toBe(DRAFT_NOTE);
  expect(await canonicalText(active)).toBe(DRAFT_NOTE);
  expect(await noteStatus(active)).not.toBe('settled');

  git('checkout', '-q', 'main');
  await synced(active);
  expect(await disk()).toBe(onReturn === 'held' ? MAIN_NOTE : DRAFT_NOTE);
  expect(await noteStatus(active)).toBe(onReturn === 'held' ? 'conflict' : 'settled');
  expect(await canonicalText(active)).toBe(DRAFT_NOTE);
  expect(errors).toEqual([]);
}

describe('a local brain locks one branch per repository and pauses on any other', () => {
  test('a switch to a branch that adds, changes and lacks files takes none of it into the brain', async () => {
    await writeFile(join(folder, 'gone.md'), 'gone\n');
    git('add', 'gone.md');
    git('commit', '-q', '-m', 'gone');
    git('checkout', '-q', '-B', 'other', 'main');
    await writeFile(join(folder, 'note.md'), 'other one\n\ntwo\n\nthree\n');
    await writeFile(join(folder, 'added.md'), 'added\n');
    git('rm', '-q', 'gone.md');
    git('add', 'note.md', 'added.md');
    git('commit', '-q', '-m', 'other');
    git('checkout', '-q', 'main');

    const active = await open();
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('gone.md'))).toBe('gone\n');

    git('checkout', '-q', 'other');
    const paused = await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/other');
    expect(paused.fenced?.reasons).toEqual(['mismatch@.:refs/heads/main:refs/heads/other']);
    expect(await canonicalText(active)).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('gone.md'))).toBeDefined();
    expect(await canonicalText(active, storedDocumentPath('gone.md'))).toBe('gone\n');
    expect(await disk()).toBe('other one\n\ntwo\n\nthree\n');
    expect(await readFile(join(folder, 'added.md'), 'utf8')).toBe('added\n');
    expect(active.gitFence.pauseReasons()).toEqual([
      {
        kind: 'mismatch',
        coverageRoot: '',
        lockedRef: 'refs/heads/main',
        checkedOutRef: 'refs/heads/other',
      },
    ]);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(await canonicalText(active)).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(await canonicalText(active, storedDocumentPath('gone.md'))).toBe('gone\n');
    expect(active.gitFence.pauseReasons()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('an app edit made while paused stays out of the folder and reaches it when the locked branch returns', async () => {
    const active = await pausedOnFeature();
    await writeThroughApp(active, DRAFT_NOTE);
    await active.files.reconcile();
    await active.files.reconcile();
    expect(await disk()).toBe(FEATURE_NOTE);
    expect(worktreeChanges()).toBe('');
    expect(await canonicalText(active)).toBe(DRAFT_NOTE);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(worktreeChanges()).toBe(' M note.md');
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });

  test('a checkout made while the app was closed pauses at the next open and keeps the pending edit', async () => {
    const first = await open();
    await synced(first);
    await writeThroughApp(first, DRAFT_NOTE);
    await first.close();
    runtime = undefined;
    git('checkout', '-q', 'feature');

    const reopened = await open();
    await pausedFor(reopened, 'mismatch@.:refs/heads/main:refs/heads/feature');
    expect(await disk()).toBe(FEATURE_NOTE);
    expect(worktreeChanges()).toBe('');
    expect(await canonicalText(reopened)).toBe(DRAFT_NOTE);

    git('checkout', '-q', 'main');
    await synced(reopened);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a switch before a queued app edit publishes keeps the edit off the other branch', async () => {
    const active = await open();
    await synced(active);
    race.armed = { when: 'writing', run: () => git('checkout', '-q', 'feature') };
    await writeThroughApp(active, DRAFT_NOTE);
    await active.files.reconcile();
    expect(race.armed).toBeUndefined();
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/feature');
    expect(await disk()).toBe(FEATURE_NOTE);
    expect(worktreeChanges()).toBe('');
    expect(await canonicalText(active)).toBe(DRAFT_NOTE);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });

  test('a branch renamed after commits is followed and sync goes on', async () => {
    const active = await open();
    await synced(active);
    git('branch', '-m', 'main', 'trunk');
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/trunk',
    );
    await writeThroughApp(active, DRAFT_NOTE);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });

  test('a git init after the import is adopted and then locks its branch', async () => {
    await rm(join(folder, '.git'), { recursive: true, force: true });
    const active = await open();
    await synced(active);
    expect(active.gitFence.currentLock().policy).toBeNull();

    git('init', '-q', '-b', 'main');
    configureTestGitRepository(folder);
    git('add', 'note.md');
    git('commit', '-q', '-m', 'base');
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/main',
    );
    await writeThroughApp(active, DRAFT_NOTE);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);

    git('checkout', '-q', '-B', 'elsewhere');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/elsewhere');
    expect(errors).toEqual([]);
  });

  test('a git init then a branch rename before the first commit keeps syncing', async () => {
    await rm(join(folder, '.git'), { recursive: true, force: true });
    git('init', '-q', '-b', 'main');
    configureTestGitRepository(folder);
    const active = await open();
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations[0]?.hasResolvedCommit).toBe(false);

    git('branch', '-M', 'renamed');
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/renamed',
    );
    await writeThroughApp(active, DRAFT_NOTE);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a detached HEAD pauses and the locked branch resumes it', async () => {
    const active = await open();
    await synced(active);
    git('checkout', '-q', '--detach', 'feature');
    await pausedFor(active, 'detached@.:refs/heads/main');
    await writeThroughApp(active, DRAFT_NOTE);
    await active.files.reconcile();
    expect(await disk()).toBe(FEATURE_NOTE);
    expect(await canonicalText(active)).toBe(DRAFT_NOTE);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  async function detachedRepositoryIn(parent: string): Promise<string> {
    const nested = join(parent, 'shelf');
    await mkdir(nested);
    git('-C', nested, 'init', '-q', '-b', 'main');
    configureTestGitRepository(nested);
    await writeFile(join(nested, 'inside.md'), 'inside\n');
    git('-C', nested, 'add', 'inside.md');
    git('-C', nested, 'commit', '-q', '-m', 'base');
    git('-C', nested, 'checkout', '-q', '--detach');
    return nested;
  }

  async function reopenedAfterNestedClone(at: string): Promise<LocalBrainRuntime> {
    const first = await open(at);
    await synced(first);
    await first.close();
    runtime = undefined;
    await detachedRepositoryIn(at);
    const reopened = await open(at);
    expect(
      reopened.storage.docRegistry.idForPath(storedDocumentPath('shelf/inside.md')),
    ).toBeUndefined();
    return reopened;
  }

  test('a nested repository with a detached HEAD cloned into a folder with no Git while the app was closed pauses the next pass before its files become pages', async () => {
    const plain = await mkdtemp(join(tmpdir(), 'ok-local-git-fence-plain-'));
    onTestFinished(() => rm(plain, { recursive: true, force: true }));
    await writeFile(join(plain, 'top.md'), 'top\n');

    const active = await reopenedAfterNestedClone(plain);
    await active.files.reconcile();
    expect(
      active.storage.docRegistry.idForPath(storedDocumentPath('shelf/inside.md')),
    ).toBeUndefined();
    expect(active.gitFence.pauseReasons()).toEqual([
      { kind: 'detached', coverageRoot: 'shelf', lockedRef: null },
    ]);
    expect(await readFile(join(plain, 'shelf', 'inside.md'), 'utf8')).toBe('inside\n');
    expect(errors).toEqual([]);
  });

  test('a nested repository with a detached HEAD cloned into the locked repository while the app was closed pauses the next pass before its files become pages', async () => {
    const active = await reopenedAfterNestedClone(folder);
    await active.files.reconcile();
    expect(
      active.storage.docRegistry.idForPath(storedDocumentPath('shelf/inside.md')),
    ).toBeUndefined();
    expect(active.gitFence.pauseReasons()).toEqual([
      { kind: 'detached', coverageRoot: 'shelf', lockedRef: null },
    ]);
    expect(errors).toEqual([]);
  });

  test('a locked ref deleted after it had commits pauses once the settle period passes', async () => {
    const active = await open();
    await synced(active);
    const tip = git('rev-parse', 'main').trim();
    git('update-ref', '-d', 'refs/heads/main');
    const first = await active.files.reconcile();
    expect(first.fenced?.reasons).toEqual(['git-settling']);
    await pausedFor(active, 'ref-missing@.:refs/heads/main');
    await writeThroughApp(active, DRAFT_NOTE);
    await active.files.reconcile();
    expect(await disk()).toBe(MAIN_NOTE);

    git('update-ref', 'refs/heads/main', tip);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a .git removed while not paused leaves a plain folder that keeps syncing', async () => {
    const active = await open();
    await synced(active);
    await rm(join(folder, '.git'), { recursive: true, force: true });
    await synced(active);
    expect(active.gitFence.currentLock().policy).toBeNull();
    await writeThroughApp(active, DRAFT_NOTE);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a .git removed while paused stays paused across a restart', async () => {
    const active = await pausedOnFeature();
    await rm(join(folder, '.git'), { recursive: true, force: true });
    await pausedFor(active, 'git-removed@.:refs/heads/main');
    await active.close();
    runtime = undefined;

    const reopened = await open();
    await pausedFor(reopened, 'git-removed@.:refs/heads/main');
    await writeThroughApp(reopened, DRAFT_NOTE);
    await reopened.files.reconcile();
    expect(await disk()).toBe(FEATURE_NOTE);
    expect(await canonicalText(reopened)).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a branch lock paused before a restart is paused again after it', async () => {
    const active = await pausedOnFeature();
    await active.close();
    runtime = undefined;

    const reopened = await open();
    const pass = await reopened.files.reconcile();
    expect(pass.fenced?.reasons).toEqual(['mismatch@.:refs/heads/main:refs/heads/feature']);
    expect(reopened.gitFence.currentLock().paused).toBe(true);
    expect(errors).toEqual([]);
  });

  test('a branch lock save that fails stops blocking sync once the lock is back at its stored value', async () => {
    const active = await open();
    await synced(active);
    await active.project.db.query(
      'ALTER TABLE local_branch_locks RENAME TO local_branch_locks_away',
    );
    git('checkout', '-q', 'feature');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/feature');
    expect(await active.gitFence.persisted()).toBe(false);
    await active.project.db.query(
      'ALTER TABLE local_branch_locks_away RENAME TO local_branch_locks',
    );

    git('checkout', '-q', 'main');
    await writeFile(join(folder, 'added.md'), 'added\n');
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('added.md'))).toBe('added\n');
    expect(active.gitFence.currentLock().paused).toBe(false);
  });

  test('a .git without a HEAD pauses and its return resumes', async () => {
    const active = await open();
    await synced(active);
    const headBytes = readFileSync(join(folder, '.git', 'HEAD'));
    rmSync(join(folder, '.git', 'HEAD'));
    await pausedFor(active, 'unreadable@.');
    await writeThroughApp(active, DRAFT_NOTE);
    await active.files.reconcile();
    expect(await disk()).toBe(MAIN_NOTE);

    writeFileSync(join(folder, '.git', 'HEAD'), headBytes);
    await synced(active);
    expect(await disk()).toBe(DRAFT_NOTE);
    expect(errors).toEqual([]);
  });

  test('a repository nested in the folder pauses on another branch and resumes on return', async () => {
    mkdirSync(join(folder, 'sub'));
    const sub = (...args: string[]): string => git('-C', 'sub', ...args);
    sub('init', '-q', '-b', 'main');
    configureTestGitRepository(join(folder, 'sub'));
    await writeFile(join(folder, 'sub', 'page.md'), 'sub main\n');
    sub('add', 'page.md');
    sub('commit', '-q', '-m', 'sub');
    sub('checkout', '-q', '-b', 'other');
    await writeFile(join(folder, 'sub', 'page.md'), 'sub other\n');
    await writeFile(join(folder, 'sub', 'extra.md'), 'extra\n');
    sub('add', 'page.md', 'extra.md');
    sub('commit', '-q', '-m', 'other');
    sub('checkout', '-q', 'main');

    const active = await open();
    await synced(active);
    expect(
      active.gitFence.currentLock().policy?.associations.map(({ coverageRoot }) => coverageRoot),
    ).toEqual(['', 'sub']);
    expect(await canonicalText(active, storedDocumentPath('sub/page.md'))).toBe('sub main\n');

    sub('checkout', '-q', 'other');
    await pausedFor(active, 'mismatch@sub:refs/heads/main:refs/heads/other');
    expect(await canonicalText(active, storedDocumentPath('sub/page.md'))).toBe('sub main\n');
    expect(
      active.storage.docRegistry.idForPath(storedDocumentPath('sub/extra.md')),
    ).toBeUndefined();
    expect(readFileSync(join(folder, 'sub', 'page.md'), 'utf8')).toBe('sub other\n');

    sub('checkout', '-q', 'main');
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('sub/page.md'))).toBe('sub main\n');
    expect(
      active.storage.docRegistry.idForPath(storedDocumentPath('sub/extra.md')),
    ).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test('a submodule pauses', async () => {
    const upstream = await mkdtemp(join(tmpdir(), 'ok-local-git-fence-submodule-'));
    onTestFinished(() => rm(upstream, { recursive: true, force: true }));
    const inUpstream = (...args: string[]): string =>
      execFileSync('git', ['-C', upstream, ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
          ),
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
    inUpstream('init', '-q', '-b', 'main');
    configureTestGitRepository(upstream);
    await writeFile(join(upstream, 'mod.md'), 'module\n');
    inUpstream('add', 'mod.md');
    inUpstream(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-q',
      '-m',
      'm',
    );
    await (await open()).close();
    runtime = undefined;
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'libs/mod');
    git('commit', '-q', '-m', 'submodule');

    const active = await open();
    const pass = await pausedFor(active, 'submodule@');
    expect(pass.fenced?.reasons).toEqual(['submodule@libs/mod']);
    expect(errors).toEqual([]);
  });

  test('a commit on the locked branch keeps publishing app edits', async () => {
    const active = await open();
    await synced(active);
    await writeFile(join(folder, 'other.md'), 'other\n');
    git('add', 'other.md');
    git('commit', '-q', '-m', 'other');
    await writeThroughApp(active, 'one\n\ntwo\n\nthree\nfour\n');
    await synced(active);
    expect(await disk()).toBe('one\n\ntwo\n\nthree\nfour\n');
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });
});

describe('a checkout in the middle of a publication', () => {
  test('between final validation and publication never settles the stale publication', () =>
    checkoutBeforePublication('two-step', 'capturing'));

  test.runIf(swapping)(
    'between final validation and the exchange never settles the stale publication, and the edit lands when the locked branch returns',
    () => checkoutBeforePublication('exchange', 'swapping', 'lands'),
  );

  test('between the link and the rename never settles the stale publication', () =>
    checkoutBeforePublication('link', 'page-linked'));
});

describe('a checkout of another branch at an outgoing deletion or asset landing', () => {
  test('just before an app deletion unlinks, the other branch file stays and the deletion lands when the locked branch returns', async () => {
    await twinBranch();
    const active = await open();
    await synced(active);
    const id = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (id === undefined) throw new Error('note is not in the catalog');
    const canPublish = LocalProjectionJournal.canPublish;
    let deletionChecks = 0;
    vi.spyOn(LocalProjectionJournal, 'canPublish').mockImplementation(async (db, ticket) => {
      if (ticket.deleted && ++deletionChecks === 2) git('checkout', '-q', 'twin');
      return canPublish.call(LocalProjectionJournal, db, ticket);
    });
    await active.storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('note.md'),
      attribution,
    });
    await active.files.reconcile();
    expect(deletionChecks).toBeGreaterThanOrEqual(2);
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/twin');
    expect(await disk()).toBe(MAIN_NOTE);
    expect(worktreeChanges()).toBe('');
    expect(await statusOf(active, id)).not.toBe('settled');

    git('checkout', '-q', 'main');
    await synced(active);
    expect(has('note.md')).toBe(false);
    expect(await statusOf(active, id)).toBe('settled');
    expect(errors).toEqual([]);
  });

  test('just before an app asset copy lands, the copy stays off the other branch and lands when the locked branch returns', async () => {
    await pictureOnBoth('side');
    const active = await open();
    await synced(active);
    const duplicated = await active.storage.docRegistry.duplicateAssetRecord?.({
      path: 'pic.png',
      attribution,
    });
    if (duplicated?.ok !== true) throw new Error('pic.png was not duplicated');
    race.armed = {
      when: 'placing',
      target: basename(duplicated.path),
      run: () => git('checkout', '-q', 'side'),
    };
    await active.files.reconcile();
    expect(race.armed).toBeUndefined();
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/side');
    expect(has(duplicated.path)).toBe(false);
    expect(worktreeChanges()).toBe('');
    expect(await custodyPaths(active)).toEqual(['pic.png']);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(await readFile(join(folder, duplicated.path))).toEqual(PNG);
    expect(await custodyPaths(active)).toEqual([duplicated.path, 'pic.png'].sort());
    expect(errors).toEqual([]);
  });

  test('after an app asset move links its new path, the source file stays on the other branch and the move finishes when the locked branch returns', async () => {
    await pictureOnBoth('side');
    const active = await open();
    await synced(active);
    const renamed = await active.storage.docRegistry.renameAssetRecord?.({
      fromPath: 'pic.png',
      toPath: 'moved.png',
      attribution,
    });
    expect(renamed?.ok).toBe(true);
    race.armed = { when: 'linked', run: () => git('checkout', '-q', 'side') };
    await active.files.reconcile();
    expect(race.armed).toBeUndefined();
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/side');
    expect(has('pic.png')).toBe(true);
    expect(git('status', '--porcelain', '--', 'pic.png')).toBe('');
    expect(await custodyPaths(active)).toEqual(['pic.png']);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(has('pic.png')).toBe(false);
    expect(has('moved.png')).toBe(true);
    expect(await custodyPaths(active)).toEqual(['moved.png']);
    expect(errors).toEqual([]);
  });

  test('after an app asset removal moves the file into the trash folder, its custody stays until the locked branch returns', async () => {
    await pictureOnBoth('side');
    const active = await open();
    await synced(active);
    const deleted = await active.storage.docRegistry.deleteAssetRecord?.({
      path: 'pic.png',
      attribution,
    });
    expect(deleted?.ok).toBe(true);
    race.armed = { when: 'removed', run: () => git('checkout', '-q', 'side') };
    await active.files.reconcile();
    expect(race.armed).toBeUndefined();
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/side');
    expect(await custodyPaths(active)).toEqual(['pic.png']);

    git('checkout', '-q', 'main');
    await synced(active);
    expect(has('pic.png')).toBe(false);
    expect(await custodyPaths(active)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe('a Git operation in progress', () => {
  test(
    'a merge stopped on a conflict holds every outgoing write until Git finishes',
    operationInProgressHolds,
  );

  test('a cherry-pick stopped on a conflict holds every outgoing write until Git finishes', async () => {
    const active = await open();
    await commitOn('main', 'main', 'main one\n\ntwo\n\nthree\n');
    await active.files.reconcile();
    expect(() => git('cherry-pick', 'feature')).toThrow();
    const conflicted = await disk();

    await writeThroughApp(active, 'main one\n\ntwo\n\nthree edited\n');
    const busy = await active.files.reconcile();
    expect(busy.fenced?.reasons).toContain('CHERRY_PICK_HEAD');
    expect(await disk()).toBe(conflicted);

    git('cherry-pick', '--abort');
    await synced(active);
    expect(await disk()).toBe('main one\n\ntwo\n\nthree edited\n');
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });
});

async function flushRefusesOnlyUnsettled(
  path: PublicationPath,
  when: 'published' | 'swapped',
): Promise<void> {
  race.path = path;
  await twinBranch();
  await writeFile(join(folder, 'second.md'), 'second\n');
  git('add', 'second.md');
  git('commit', '-q', '-m', 'second');
  const active = await open();
  await active.files.reconcile();
  const id = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  const settled = active.storage.docRegistry.idForPath(storedDocumentPath('second.md'));
  if (id === undefined || settled === undefined) throw new Error('a note is not in the catalog');
  race.armed = {
    when,
    run: () => {
      throw new Error('publication interrupted');
    },
  };
  await writeThroughApp(active, 'draft one\n\ntwo\n\nthree\n');
  await active.files.reconcile().catch(() => undefined);
  expect(race.armed).toBeUndefined();
  errors.length = 0;
  const lock = join(folder, '.git', 'index.lock');
  writeFileSync(lock, '');
  await expect(active.files.flushDocuments([id])).rejects.toThrow('cannot publish while');
  await expect(active.files.flushDocuments([settled])).resolves.toBeUndefined();
  await rmSync(lock);
  await active.files.flushDocuments([id]);
}

describe('waiting out a short fence', () => {
  test('flushDocuments refuses only for a requested document that still has unsettled work', () =>
    flushRefusesOnlyUnsettled('two-step', 'published'));

  test.runIf(swapping)(
    'flushDocuments refuses only for a requested document whose exchange is still unsettled',
    () => flushRefusesOnlyUnsettled('exchange', 'swapped'),
  );

  test('a wait cut short by close fails as a closed sync', async () => {
    await twinBranch();
    const active = await open();
    await active.files.reconcile();
    await writeThroughApp(active, 'draft one\n\ntwo\n\nthree\n');
    const lock = join(folder, '.git', 'index.lock');
    writeFileSync(lock, '');
    const flushing = active.files
      .flushDocuments([active.storage.docRegistry.idForPath(storedDocumentPath('note.md')) ?? ''])
      .catch((error: unknown) => error);
    await sleep(50);
    await active.close();
    runtime = undefined;
    const failure = await flushing;
    expect(failure).toBeInstanceOf(LocalFileSyncClosedError);
    await rmSync(lock);
  });
});

describe('a short Git index lock', () => {
  test('is waited out before a settled document is flushed', async () => {
    const active = await open();
    await active.files.reconcile();
    const id = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (id === undefined) throw new Error('note is not in the catalog');
    const lock = join(folder, '.git', 'index.lock');
    await writeFile(lock, '');
    const released = new Promise<void>((resolve) => {
      setTimeout(() => {
        void rm(lock).then(resolve);
      }, 300);
    });
    await expect(active.files.flushDocuments([id])).resolves.toBeUndefined();
    await released;
    expect(errors).toEqual([]);
  });

  test('is waited out before an operation that needs settled files', async () => {
    const active = await open();
    await active.files.reconcile();
    const lock = join(folder, '.git', 'index.lock');
    await writeFile(lock, '');
    const released = new Promise<void>((resolve) => {
      setTimeout(() => {
        void rm(lock).then(resolve);
      }, 300);
    });
    await expect(active.files.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
    await released;
    expect(errors).toEqual([]);
  });

  test('that persists past the wait refuses the next caller without waiting again', async () => {
    const active = await open();
    await active.files.reconcile();
    await writeFile(join(folder, '.git', 'index.lock'), '');
    const first = Date.now();
    await expect(active.files.withFilesSettled(async () => 'ran')).rejects.toThrow('index.lock');
    const waited = Date.now() - first;
    const second = Date.now();
    await expect(active.files.withFilesSettled(async () => 'ran')).rejects.toThrow('index.lock');
    expect(Date.now() - second).toBeLessThan(waited / 2);
    expect(errors).toEqual([]);
  });

  test('gives a new lock its full wait once an earlier one that outlasted it cleared', async () => {
    const active = await open();
    await active.files.reconcile();
    const lock = join(folder, '.git', 'index.lock');
    await writeFile(lock, '');
    await expect(active.files.withFilesSettled(async () => 'ran')).rejects.toThrow('index.lock');
    await rm(lock);
    await active.files.reconcile();
    await writeFile(lock, '');
    const released = new Promise<void>((resolve) => {
      setTimeout(() => {
        void rm(lock).then(resolve);
      }, 300);
    });
    await expect(active.files.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
    await released;
    expect(errors).toEqual([]);
  });
});

describe('an interrupted publication link that outlasts every retry turn', () => {
  beforeEach(() => {
    race.path = 'two-step';
  });

  test('recovers the held document without an alias error and settles the exact bytes', async () => {
    const active = await open();
    await active.files.reconcile();
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    expect(docId).toBeDefined();

    let linked: number | undefined;
    const seen = new Promise<void>((resolve) => {
      race.interrupt = {
        reached: (nlink) => {
          linked = nlink;
          resolve();
        },
      };
    });

    race.recoveryInterrupt = 1;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    await seen;
    expect(linked).toBe(2);
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(2n);

    const held = await active.files.reconcile();
    expect(held.namespaceChanges).toEqual([]);
    expect(held.conflicts).not.toContain(docId);
    expect(race.recoveryInterrupt).toBe(0);
    expect(race.proofReads).toBeGreaterThan(0);
    await active.files.reconcile();
    expect(await disk()).toBe('one\n\ntwo\n\nthree drafted\n');
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(1n);
    expect(await noteStatus(active)).toBe('settled');
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(docId);
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);

    await runtime?.close();
    runtime = undefined;
    const reopened = await open();
    expect(await canonicalText(reopened)).toBe('one\n\ntwo\n\nthree drafted\n');
    expect(reopened.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(docId);
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);
  });

  test('a publication that finishes during the ownership proof is retried, not refused', async () => {
    const active = await open();
    await active.files.reconcile();
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    let linked: number | undefined;
    const seen = new Promise<void>((resolve) => {
      race.interrupt = {
        reached: (nlink) => {
          linked = nlink;
          resolve();
        },
      };
    });
    race.finishDuringProof = true;
    race.recoveryInterrupt = 1;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    await seen;
    expect(linked).toBe(2);

    await expect(active.files.reconcile()).resolves.toMatchObject({ namespaceChanges: [] });
    expect(race.finishOnArtifact).toBeUndefined();
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(1n);
    expect(await disk()).toBe('one\n\ntwo\n\nthree drafted\n');
    expect(await noteStatus(active)).toBe('settled');
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(docId);
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);

    await runtime?.close();
    runtime = undefined;
    const reopened = await open();
    expect(await canonicalText(reopened)).toBe('one\n\ntwo\n\nthree drafted\n');
    expect(reopened.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(docId);
  });

  test('a publication whose names are both removed during the ownership proof is retried, not refused', async () => {
    const active = await open();
    await active.files.reconcile();
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { reached: resolve };
    });
    race.finishDuringProof = true;
    race.recoveryInterrupt = 1;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    expect(await linked).toBe(2);
    race.alsoRemove = join(folder, 'note.md');

    await active.files.reconcile();
    expect(race.finishOnArtifact).toBeUndefined();
    expect(race.alsoRemove).toBeUndefined();
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);
  });

  test('an interrupted rename publication is held for the document still mapped at its source', async () => {
    const active = await open();
    await active.files.reconcile();
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (docId === undefined) throw new Error('note is not in the catalog');
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { target: 'renamed.md', reached: resolve };
    });
    race.recoveryInterrupt = 1;
    race.recoveryArtifact = publicationArtifactPrefix('renamed.md', 'stage');
    await active.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('note.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    });
    expect(await linked).toBe(2);
    expect(statSync(join(folder, 'renamed.md'), { bigint: true }).nlink).toBe(2n);

    const held = await active.files.reconcile();
    expect(held.namespaceChanges).toEqual([]);
    expect(held.conflicts).not.toContain(docId);
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);
    expect(race.recoveryInterrupt).toBe(0);
    expect(race.proofReads).toBeGreaterThan(0);
    await active.files.reconcile();
    expect(has('note.md')).toBe(false);
    expect(await readFile(join(folder, 'renamed.md'), 'utf8')).toBe('one\n\ntwo\n\nthree\n');
    expect(statSync(join(folder, 'renamed.md'), { bigint: true }).nlink).toBe(1n);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(docId);
    expect(await statusOf(active, docId)).toBe('settled');
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);

    await runtime?.close();
    runtime = undefined;
    const reopened = await open();
    expect(reopened.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(docId);
    expect(await readFile(join(folder, 'renamed.md'), 'utf8')).toBe('one\n\ntwo\n\nthree\n');
  });

  test('an interrupted first publication of a page created in the app is held before it has a mapping', async () => {
    const active = await open();
    await active.files.reconcile();
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { target: 'fresh.md', reached: resolve };
    });
    race.recoveryInterrupt = 1;
    race.recoveryArtifact = publicationArtifactPrefix('fresh.md', 'stage');
    await active.storage.docRegistry.create(storedDocumentPath('fresh.md'));
    await writeThroughApp(active, 'fresh text\n', storedDocumentPath('fresh.md'));
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('fresh.md'));
    if (docId === undefined) throw new Error('fresh is not in the catalog');
    expect(await linked).toBe(2);
    expect(statSync(join(folder, 'fresh.md'), { bigint: true }).nlink).toBe(2n);

    const held = await active.files.reconcile();
    expect(held.namespaceChanges).toEqual([]);
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);
    expect(race.recoveryInterrupt).toBe(0);
    expect(race.proofReads).toBeGreaterThan(0);
    await active.files.reconcile();
    expect(await readFile(join(folder, 'fresh.md'), 'utf8')).toBe('fresh text\n');
    expect(statSync(join(folder, 'fresh.md'), { bigint: true }).nlink).toBe(1n);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('fresh.md'))).toBe(docId);
    expect(await statusOf(active, docId)).toBe('settled');

    await runtime?.close();
    runtime = undefined;
    const reopened = await open();
    expect(reopened.storage.docRegistry.idForPath(storedDocumentPath('fresh.md'))).toBe(docId);
    expect(await readFile(join(folder, 'fresh.md'), 'utf8')).toBe('fresh text\n');
  });

  test('an interrupted restore of the displaced file is held through its capture link', async () => {
    const active = await open();
    await active.files.reconcile();
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (docId === undefined) throw new Error('note is not in the catalog');
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { link: false, next: { source: 'capture', reached: resolve } };
    });
    race.recoveryInterrupt = 2;
    race.recoveryArtifact = publicationArtifactPrefix('note.md', 'capture');
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    expect(await linked).toBe(2);
    expect(race.interrupt).toBeUndefined();
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(2n);

    const held = await active.files.reconcile();
    expect(held.namespaceChanges).toEqual([]);
    expect(held.conflicts).not.toContain(docId);
    expect(race.recoveryInterrupt).toBe(0);
    expect(race.proofReads).toBeGreaterThan(0);
    await active.files.reconcile();
    expect(await disk()).toBe('one\n\ntwo\n\nthree drafted\n');
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(1n);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(docId);
    expect(await noteStatus(active)).toBe('settled');
    expect(errors.map(String).filter((message) => message.includes('aliased'))).toEqual([]);
  });

  test('an alias held by an abandoned inventory attempt does not shield its document in the walk the pass keeps', async () => {
    await mkdir(join(folder, 'zz'));
    await writeFile(join(folder, 'zz', 'last.md'), 'last in the walk\n');
    const active = await open();
    await active.files.reconcile();
    const docId = active.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (docId === undefined) throw new Error('note is not in the catalog');
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { reached: resolve };
    });
    race.recoveryInterrupt = Number.MAX_SAFE_INTEGER;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    expect(await linked).toBe(2);
    await active.files.close();
    race.recoveryInterrupt = 1;
    const stagePath = race.stagePath;
    if (stagePath === undefined) throw new Error('the publication was not interrupted');
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(2n);

    const root = await identifyRoot(folder);
    const sync = new LocalFileSync({
      db: active.project.db,
      storage: active.storage,
      root,
      filter: active.project.intakeFilter,
      bindingId: active.project.bindingId,
      projector: new LocalProjector({
        db: active.project.db,
        bindingId: active.project.bindingId,
        folder: root.path,
        transactCanonical: active.storage.transactCanonical,
      }),
      publishResident: async () => undefined,
    });
    race.afterProofRead = async () => {
      await rm(join(folder, 'note.md'));
      await rm(stagePath);
      await rm(join(folder, 'zz'), { recursive: true });
    };
    try {
      const result = await sync.reconcile();
      expect(race.afterProofRead).toBeUndefined();
      expect(race.recoveryInterrupt).toBe(0);
      expect(result.conflicts).toContain(docId);
    } finally {
      await sync.close();
    }
  });

  test('a recorded link whose artifact is no longer at its recorded path is held as a hard link and keeps its document', async () => {
    const active = await open();
    await active.files.reconcile();
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { reached: resolve };
    });
    race.recoveryInterrupt = 1;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    expect(await linked).toBe(2);
    const stagePath = race.stagePath;
    if (stagePath === undefined) throw new Error('the publication was not interrupted');
    renameSync(stagePath, `${stagePath}.elsewhere`);
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(2n);

    expect((await active.files.reconcile()).heldNames).toEqual([
      { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
    ]);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeDefined();
    expect(race.proofReads).toBeGreaterThan(0);
  });

  test('a recorded publication link with a third link is held as a hard link', async () => {
    const active = await open();
    await active.files.reconcile();
    const linked = new Promise<number>((resolve) => {
      race.interrupt = { reached: resolve };
    });
    race.recoveryInterrupt = 1;
    await writeThroughApp(active, 'one\n\ntwo\n\nthree drafted\n');
    expect(await linked).toBe(2);
    linkSync(join(folder, 'note.md'), join(folder, 'third-link'));
    expect(statSync(join(folder, 'note.md'), { bigint: true }).nlink).toBe(3n);

    expect((await active.files.reconcile()).heldNames).toEqual([
      { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
    ]);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeDefined();
  });

  test('a look-alike link with no live publication record is held as a hard link', async () => {
    const active = await open();
    await active.files.reconcile();
    linkSync(
      join(folder, 'note.md'),
      join(folder, `note.md.publication-stage${ATOMIC_TEMP_INFIX}not-a-publication`),
    );
    expect((await active.files.reconcile()).heldNames).toEqual([
      { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
    ]);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeDefined();
    expect(await disk()).toBe('one\n\ntwo\n\nthree\n');
  });
});

describe('an exact older copy of text an app write replaced on disk', () => {
  const first = 'first draft\n\ntwo\n\nthree\n';
  const second = 'second draft\n\ntwo\n\nthree\n';

  async function writeAndProject(
    active: LocalBrainRuntime,
    content: string,
    at = folder,
  ): Promise<void> {
    await writeThroughApp(active, content);
    expect((await active.files.reconcileSettled()).fenced).toBeUndefined();
    expect(await readFile(join(at, 'note.md'), 'utf8')).toBe(content);
  }

  let olderCopiesBefore = 0;
  beforeEach(() => {
    olderCopiesBefore = getMetrics().staleExternalWriteRefused;
  });

  function olderCopiesKeptOut(): number {
    return getMetrics().staleExternalWriteRefused - olderCopiesBefore;
  }

  test('a copy saved outside Git keeps the newer text in the document and on disk', async () => {
    const active = await open();
    await active.files.reconcile();
    await writeAndProject(active, first);
    await writeAndProject(active, second);
    await writeFile(join(folder, 'note.md'), first);
    await active.files.reconcile();
    expect(await canonicalText(active)).toBe(second);
    expect(await disk()).toBe(second);
    expect(olderCopiesKeptOut()).toBe(1);
    expect(await noteStatus(active)).toBe('settled');
    expect(errors).toEqual([]);
  });

  test('in a folder with no Git repository an exact older copy keeps the newer text', async () => {
    await rm(join(folder, '.git'), { recursive: true, force: true });
    const active = await open();
    await active.files.reconcile();
    await writeAndProject(active, first);
    await writeAndProject(active, second);
    await writeFile(join(folder, 'note.md'), first);
    await active.files.reconcile();
    expect(await canonicalText(active)).toBe(second);
    expect(await disk()).toBe(second);
    expect(olderCopiesKeptOut()).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a branch switched away and back with no pass between brings back the committed text', async () => {
    const active = await open();
    await active.files.reconcile();
    await writeAndProject(active, first);
    git('commit', '-q', '-am', 'first');
    await writeAndProject(active, second);
    git('checkout', '-qf', 'feature');
    git('checkout', '-q', 'main');
    expect(await disk()).toBe(first);
    expect((await active.files.reconcileSettled()).fenced).toBeUndefined();
    expect(await canonicalText(active)).toBe(first);
    expect(await disk()).toBe(first);
    expect(olderCopiesKeptOut()).toBe(0);
    expect(errors).toEqual([]);
  });

  test.each([
    ['git stash', () => git('stash', '-q')],
    ['git checkout -- note.md', () => git('checkout', '-q', '--', 'note.md')],
    ['git restore note.md', () => git('restore', 'note.md')],
  ])('%s brings back the committed text, and only that pass is exempt', async (_, restore) => {
    const active = await open();
    await active.files.reconcile();
    await writeAndProject(active, first);
    git('commit', '-q', '-am', 'first');
    await writeAndProject(active, second);
    restore();
    expect(await disk()).toBe(first);
    expect((await active.files.reconcileSettled()).fenced).toBeUndefined();
    expect(await canonicalText(active)).toBe(first);
    expect(olderCopiesKeptOut()).toBe(0);

    await writeAndProject(active, second);
    await writeFile(join(folder, 'note.md'), first);
    await active.files.reconcile();
    expect(await canonicalText(active)).toBe(second);
    expect(await disk()).toBe(second);
    expect(olderCopiesKeptOut()).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a stash seen first by a targeted refresh brings back the committed text, and a later stale copy is kept out there', async () => {
    const active = await open();
    await active.files.reconcile();
    await writeAndProject(active, first);
    git('commit', '-q', '-am', 'first');
    await writeAndProject(active, second);
    git('stash', '-q');
    expect(await disk()).toBe(first);
    await reconcileUntilChecked(active, storedDocumentPath('note.md'));
    expect(await canonicalText(active)).toBe(first);
    expect(olderCopiesKeptOut()).toBe(0);

    await writeAndProject(active, second);
    await writeFile(join(folder, 'note.md'), first);
    await active.files.recheckDocuments([storedDocumentPath('note.md')]);
    expect(await canonicalText(active)).toBe(second);
    expect(olderCopiesKeptOut()).toBe(1);
    expect(errors).toEqual([]);
  });

  test('a stash made while the brain is closed brings back the committed text when it reopens', async () => {
    const before = await open();
    await before.files.reconcile();
    await writeAndProject(before, first);
    git('commit', '-q', '-am', 'first');
    await writeAndProject(before, second);
    await before.close();
    runtime = undefined;
    git('stash', '-q');
    expect(await disk()).toBe(first);
    const after = await open();
    expect((await after.files.reconcileSettled()).fenced).toBeUndefined();
    expect(await canonicalText(after)).toBe(first);
    expect(await disk()).toBe(first);
    expect(olderCopiesKeptOut()).toBe(0);
    expect(errors).toEqual([]);
  });

  test('a linked worktree reads its own index, so a stash there brings back the committed text', async () => {
    const linkedRoot = await mkdtemp(join(tmpdir(), 'ok-local-git-fence-linked-'));
    const linked = join(linkedRoot, 'wt');
    onTestFinished(async () => {
      await runtime?.close();
      runtime = undefined;
      await rm(linkedRoot, { recursive: true, force: true });
    });
    git('worktree', 'add', '-q', '-b', 'linked', linked, 'main');
    const fence = new LocalGitFence(linked);
    fence.observe();
    const index = lstatSync(join(folder, '.git', 'worktrees', 'wt', 'index'), { bigint: true });
    expect(JSON.parse(fence.historyMark() ?? 'null')[0]).toBe(
      `${index.ino}:${index.size}:${index.mtimeNs}`,
    );

    const active = await open(linked);
    await active.files.reconcile();
    await writeAndProject(active, first, linked);
    git('-C', linked, 'commit', '-q', '-am', 'first');
    await writeAndProject(active, second, linked);
    git('-C', linked, 'stash', '-q');
    expect(await readFile(join(linked, 'note.md'), 'utf8')).toBe(first);
    expect((await active.files.reconcileSettled()).fenced).toBeUndefined();
    expect(await canonicalText(active)).toBe(first);
    expect(olderCopiesKeptOut()).toBe(0);
    expect(errors).toEqual([]);
  });
});

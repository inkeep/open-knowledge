import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger, stageFileContentInto } from '@inkeep/openknowledge-server';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import { createBrainStorageProviders as createProjectStorageProviders } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalFileSync } from './file-sync.ts';
import { LocalGitFence } from './git-fence.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

const BUDGET_MS = 1_000;

const NOTE = '# Note\n';
const OTHER_BRANCH_NOTE = '# Note\n\nOn the other branch.\n';

function git(folder: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: folder,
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

interface DeadlineFixture {
  readonly sync: LocalFileSync;
  readonly folder: string;
  readonly canonicalText: () => Promise<string>;
  readonly editInApp: (content: string) => Promise<void>;
  readonly openConflicts: () => Promise<string[]>;
}

async function syncWithSettleDocument(
  settleDocument: (lineage: unknown, timeoutMs: number) => Promise<boolean>,
  options: {
    readonly prepareGit?: (folder: string) => void;
    readonly prepareFolder?: (folder: string) => void;
    readonly filter?: ConstructorParameters<typeof LocalFileSync>[0]['filter'];
    readonly publishResident?: () => Promise<void>;
  } = {},
): Promise<DeadlineFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-agent-write-deadline-')));
  const resources: { db?: NodeProjectDb; sync?: LocalFileSync } = {};
  onTestFinished(async () => {
    vi.useRealTimers();
    try {
      await resources.sync?.close();
    } finally {
      try {
        await resources.db?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  await mkdir(folder);
  await mkdir(state);
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  await writeFile(join(folder, 'note.md'), NOTE, { flag: 'wx', flush: true });
  options.prepareFolder?.(folder);
  if (options.prepareGit !== undefined) {
    options.prepareGit(folder);
    ageGitMetadata(folder);
  }
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation: randomUUID(),
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.git' },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  await storage.lease.acquire();
  let gitFence: LocalGitFence | undefined;
  if (options.prepareGit !== undefined) {
    gitFence = new LocalGitFence(folder);
    gitFence.accept(gitFence.observe());
  }
  const projector = new LocalProjector({
    db,
    folder,
    bindingId,
    transactCanonical: storage.transactCanonical,
  });
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId,
    filter: options.filter ?? {
      isExcluded: () => false,
      isDirExcluded: (path) => path === '.openknowledge' || path === '.git',
    },
    projector: {
      recoverOwnedPublications: (options) => projector.recoverOwnedPublications(options),
      close: () => projector.close(),
      heldMove: (revision) => projector.heldMove(revision),
      admitPublicationDestination: (file, ownerDocId) =>
        projector.admitPublicationDestination(file, ownerDocId),
      drain: async (options) => projector.drain(options),
    },
    publishResident: options.publishResident ?? (async () => undefined),
    settleDocument,
    ...(gitFence === undefined ? {} : { gitFence }),
  });
  resources.sync = sync;
  const canonicalText = async (): Promise<string> => {
    const document = new Y.Doc();
    type LoadPayload = Parameters<
      NonNullable<typeof storage.collaborationPersistence.extension.onLoadDocument>
    >[0];
    try {
      await storage.collaborationPersistence.extension.onLoadDocument?.({
        document,
        documentName: storedDocumentPath('note.md'),
      } as unknown as LoadPayload);
      return document.getText('source').toString();
    } finally {
      document.destroy();
    }
  };
  const editInApp = async (content: string): Promise<void> => {
    const docId = storage.docRegistry.idForPath(storedDocumentPath('note.md'));
    if (docId === undefined) throw new Error('The fixture has no note document');
    await storage.transactCanonical((tx) => {
      const epoch = tx.query<{ current_epoch: string }>(
        'SELECT current_epoch FROM docs WHERE doc_id = ?',
        [docId],
      ).rows[0]?.current_epoch;
      if (epoch === undefined) throw new Error('The fixture note has no epoch');
      const document = new Y.Doc();
      try {
        replayDocStateInTransaction(tx, document, docId, epoch, readLogHead(tx, docId, epoch));
        appendLogUpdate(tx, {
          docId,
          epoch,
          bytes: stageFileContentInto(document, content),
          principal: 'user',
          session: 'editor',
          brainId,
          actorTimestamp: Date.now(),
        });
      } finally {
        document.destroy();
      }
    });
  };
  const openConflicts = async (): Promise<string[]> =>
    (
      await db.query<{ reason: string }>(
        'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
        [],
      )
    ).rows.map(({ reason }) => reason);
  return { sync, folder, canonicalText, editInApp, openConflicts };
}

test('the intake before an agent write consults the content filter for the page alone, not for the pages beside it', async () => {
  const consulted: string[] = [];
  const fixture = await syncWithSettleDocument(async () => true, {
    prepareFolder: (folder) => {
      for (const name of ['sibling-1.md', 'sibling-2.md', 'diagram.png'])
        writeFileSync(join(folder, name), '# Sibling\n');
      mkdirSync(join(folder, 'nested'));
      writeFileSync(join(folder, 'nested', 'deep.md'), '# Deep\n');
    },
    filter: {
      isExcluded: (path) => {
        consulted.push(path);
        return false;
      },
      isDirExcluded: (path) => {
        consulted.push(`${path}/`);
        return path === '.openknowledge' || path === '.git';
      },
    },
  });
  await writeFile(join(fixture.folder, 'note.md'), `${NOTE}\nSaved outside.\n`);
  consulted.length = 0;

  expect(
    await fixture.sync.takeInBeforeAgentWrite(storedDocumentPath('note.md'), BUDGET_MS),
  ).toMatchObject({
    kind: 'taken-in',
  });
  expect(consulted).toContain('note.md');
  expect(consulted.filter((path) => path !== 'note.md')).toEqual([]);
});

test('each nested wait of an agent-write settle gets only the time left on the settle budget', async () => {
  const waits: number[] = [];
  const { sync } = await syncWithSettleDocument(async (_lineage, timeoutMs) => {
    waits.push(timeoutMs);
    if (waits.length === 1) vi.advanceTimersByTime(600);
    return true;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  expect(
    await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({
    saved: true,
  });
  expect(waits).toEqual([BUDGET_MS, BUDGET_MS - 600]);
});

test('a nested wait with no time left is not started, and the settle answers late', async () => {
  const waits: number[] = [];
  const { sync } = await syncWithSettleDocument(async (_lineage, timeoutMs) => {
    waits.push(timeoutMs);
    vi.advanceTimersByTime(BUDGET_MS);
    return true;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  expect(
    await sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({
    saved: false,
    reason: 'late',
  });
  await sync.takeInBeforeAgentWrite(storedDocumentPath('missing.md'), BUDGET_MS);
  expect(waits).toEqual([BUDGET_MS]);
});

interface HeldWait {
  readonly reached: Promise<void>;
  readonly release: () => void;
  readonly settleDocument: () => Promise<boolean>;
}

function holdFirstWait(): HeldWait {
  let release = (): void => undefined;
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const released = new Promise<boolean>((resolve) => {
    release = () => resolve(true);
  });
  let calls = 0;
  return {
    reached,
    release: () => release(),
    settleDocument: async () => {
      calls++;
      if (calls > 1) return true;
      reach();
      return released;
    },
  };
}

function answeredYet<T>(answer: Promise<T>): Promise<T | 'unanswered'> {
  return Promise.race([
    answer,
    new Promise<'unanswered'>((resolve) => setImmediate(() => resolve('unanswered'))),
  ]);
}

test('an agent-write settle already running when its budget runs out answers late before its wait ends', async () => {
  const held = holdFirstWait();
  const { sync } = await syncWithSettleDocument(held.settleDocument);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  const answer = sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
    intake: false,
    budgetMs: BUDGET_MS,
  });
  await held.reached;
  vi.advanceTimersByTime(BUDGET_MS);

  try {
    expect(await answeredYet(answer)).toEqual({ saved: false, reason: 'late' });
  } finally {
    held.release();
  }
});

test('a settle that fails after answering late logs the failure with its document and step', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const failure = new Error('The save wait failed');
  let fail = (): void => undefined;
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { sync } = await syncWithSettleDocument(
    () =>
      new Promise<boolean>((_resolve, reject) => {
        fail = () => reject(failure);
        reach();
      }),
  );
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  const answer = sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
    intake: false,
    budgetMs: BUDGET_MS,
  });
  await reached;
  vi.advanceTimersByTime(BUDGET_MS);
  expect(await answer).toEqual({ saved: false, reason: 'late' });
  fail();
  await sync.takeInBeforeAgentWrite(storedDocumentPath('missing.md'), BUDGET_MS);

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    { err: failure, stage: 'after-commit', 'doc.name': 'note.md' },
    'Agent write file work failed after its answer',
  );
});

test('an agent-write intake already running when its budget runs out is answered with what it took in', async () => {
  const held = holdFirstWait();
  const fixture = await syncWithSettleDocument(held.settleDocument);
  const outside = `${NOTE}\nEdited outside.\n`;
  await writeFile(join(fixture.folder, 'note.md'), outside);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  const answer = fixture.sync.takeInBeforeAgentWrite(storedDocumentPath('note.md'), BUDGET_MS);
  await held.reached;
  vi.advanceTimersByTime(BUDGET_MS);

  try {
    expect(await answeredYet(answer)).toBe('unanswered');
  } finally {
    held.release();
  }
  expect(await answer).toEqual({
    kind: 'taken-in',
    mergeOutcome: 'clean',
    baseBytes: Buffer.byteLength(NOTE),
    diskBytes: Buffer.byteLength(outside),
  });
  expect(await fixture.canonicalText()).toBe(outside);
});

function ageGitMetadata(folder: string): void {
  const longAgo = new Date(Date.now() - 3_600_000);
  const gitDir = join(folder, '.git');
  for (const entry of ['', ...readdirSync(gitDir, { recursive: true, encoding: 'utf8' })])
    utimesSync(join(gitDir, entry), longAgo, longAgo);
}

function prepareTwoBranches(folder: string): void {
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', 'base');
  git(folder, 'checkout', '-q', '-b', 'other');
  writeFileSync(join(folder, 'note.md'), OTHER_BRANCH_NOTE);
  git(folder, 'commit', '-q', '-am', 'other');
  git(folder, 'checkout', '-q', 'main');
}

async function syncCheckingOutDuringFirstWait(): Promise<
  DeadlineFixture & { readonly checkouts: () => number }
> {
  let checkouts = 0;
  const fixture = await syncWithSettleDocument(
    async () => {
      if (checkouts === 0) git(fixture.folder, 'checkout', '-q', 'other');
      checkouts++;
      return true;
    },
    { prepareGit: prepareTwoBranches },
  );
  return { ...fixture, checkouts: () => checkouts };
}

test('a Git checkout that finishes while an agent-write intake waits defers the intake and takes nothing in', async () => {
  const fixture = await syncCheckingOutDuringFirstWait();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  expect(
    await fixture.sync.takeInBeforeAgentWrite(storedDocumentPath('note.md'), BUDGET_MS),
  ).toEqual({
    kind: 'deferred',
  });
  expect(fixture.checkouts()).toBe(1);
  expect(await readFile(join(fixture.folder, 'note.md'), 'utf8')).toBe(OTHER_BRANCH_NOTE);
  expect(await fixture.canonicalText()).toBe(NOTE);
});

test('a Git checkout of another branch that finishes while an at-save intake waits is held for the branch and takes nothing in', async () => {
  const fixture = await syncCheckingOutDuringFirstWait();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

  expect(
    await fixture.sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({
    saved: false,
    reason: 'branch-paused',
    pause: { kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'other' },
  });
  expect(fixture.checkouts()).toBe(2);
  expect(await readFile(join(fixture.folder, 'note.md'), 'utf8')).toBe(OTHER_BRANCH_NOTE);
  expect(await fixture.canonicalText()).toBe(NOTE);
});

test('a save whose second take-in is deferred answers held, and the next pass takes the outside edit in and writes the page', async () => {
  let waits = 0;
  const fixture = await syncWithSettleDocument(async () => ++waits !== 2);
  await fixture.editInApp(`${NOTE}\nEdited in the app.\n`);
  await writeFile(join(fixture.folder, 'note.md'), `${NOTE}\nEdited outside.\n`);

  expect(
    await fixture.sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({ saved: false, reason: 'held' });
  expect({ waits, conflicts: await fixture.openConflicts() }).toEqual({
    waits: 2,
    conflicts: ['external-edit'],
  });

  await fixture.sync.reconcile();
  const saved = await readFile(join(fixture.folder, 'note.md'), 'utf8');
  expect({
    app: saved.includes('Edited in the app.'),
    outside: saved.includes('Edited outside.'),
    conflicts: await fixture.openConflicts(),
  }).toEqual({ app: true, outside: true, conflicts: [] });
});

test('a save whose file is removed before its second take-in answers held, and the next pass writes the page again', async () => {
  let waits = 0;
  const fixture = await syncWithSettleDocument(async () => {
    if (++waits === 2) await rm(join(fixture.folder, 'note.md'));
    return true;
  });
  await fixture.editInApp(`${NOTE}\nEdited in the app.\n`);
  await writeFile(join(fixture.folder, 'note.md'), `${NOTE}\nEdited outside.\n`);

  expect(
    await fixture.sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({ saved: false, reason: 'held' });
  expect({ waits, conflicts: await fixture.openConflicts() }).toEqual({
    waits: 2,
    conflicts: ['external-edit'],
  });

  await fixture.sync.reconcile();
  expect({
    file: await readFile(join(fixture.folder, 'note.md'), 'utf8'),
    conflicts: await fixture.openConflicts(),
  }).toEqual({ file: `${NOTE}\nEdited in the app.\n`, conflicts: [] });
});

test('a save whose second take-in lands before a new outside edit answers held, and the next pass takes that edit in and writes the page', async () => {
  let publishes = 0;
  const fixture = await syncWithSettleDocument(async () => true, {
    publishResident: async () => {
      if (++publishes === 1)
        await writeFile(
          join(fixture.folder, 'note.md'),
          `${NOTE}\nEdited outside.\n\nEdited outside again.\n`,
        );
    },
  });
  await fixture.editInApp(`${NOTE}\nEdited in the app.\n`);
  await writeFile(join(fixture.folder, 'note.md'), `${NOTE}\nEdited outside.\n`);

  expect(
    await fixture.sync.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: BUDGET_MS,
    }),
  ).toEqual({ saved: false, reason: 'held' });
  expect({ publishes, conflicts: await fixture.openConflicts() }).toEqual({
    publishes: 1,
    conflicts: ['external-edit'],
  });

  await fixture.sync.reconcile();
  const saved = await readFile(join(fixture.folder, 'note.md'), 'utf8');
  expect({
    app: saved.includes('Edited in the app.'),
    outside: saved.includes('Edited outside again.'),
    conflicts: await fixture.openConflicts(),
  }).toEqual({ app: true, outside: true, conflicts: [] });
});

import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { link, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { KEPT_VERSION_NOTICE_REASON, keptVersionNoticeOf } from './document-notices.ts';
import { changeAfterBirth } from './file-birth.test-helper.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const base = '# Notes\n\nShared paragraph.\n\nSecond paragraph.\n';
const live = base.replace('Shared paragraph.', 'Shared paragraph, edited here.');
const outside = base.replace('Shared paragraph.', 'Shared paragraph, edited outside.');
const oneBlockKept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };

let runtime: LocalBrainRuntime | undefined;
const residents = new Map<DocumentPath, Y.Doc>();
const directories: string[] = [];

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  for (const document of residents.values()) document.destroy();
  residents.clear();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

interface Fixture {
  readonly active: LocalBrainRuntime;
  readonly note: string;
  readonly heldPublication: Set<string>;
  readonly heldIntake: Set<string>;
  readonly unreachableResidents: Set<string>;
}

async function open(
  prepare?: (folder: string) => void,
  atRestart?: (folder: string) => void,
): Promise<Fixture> {
  const folder = await mkdtemp(join(tmpdir(), 'ok-agent-write-intake-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'ok-agent-write-intake-state-'));
  directories.push(folder, stateRoot);
  await writeFile(join(folder, 'note.md'), base);
  prepare?.(folder);
  const heldPublication = new Set<string>();
  const heldIntake = new Set<string>();
  const unreachableResidents = new Set<string>();
  if (atRestart !== undefined) {
    const first = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: () => undefined,
    });
    await first.close();
    atRestart(folder);
  }
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async (name) => {
      if (unreachableResidents.has(name))
        throw new Error(`The live document ${name} is unreachable`);
      return residents.get(name);
    },
    invalidateResident: async (name) => {
      residents.get(name)?.destroy();
      residents.delete(name);
    },
    holdPublication: (relPath) => heldPublication.has(relPath),
    holdIntake: (relPath) => heldIntake.has(relPath),
    onError: () => undefined,
  });
  return {
    active: runtime,
    note: join(folder, 'note.md'),
    heldPublication,
    heldIntake,
    unreachableResidents,
  };
}

async function load(active: LocalBrainRuntime, documentName: DocumentPath): Promise<Y.Doc> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName,
  } as unknown as LoadPayload);
  return document;
}

async function editLive(active: LocalBrainRuntime, content: string): Promise<void> {
  let document = residents.get(storedDocumentPath('note.md'));
  if (document === undefined) {
    document = await load(active, storedDocumentPath('note.md'));
    residents.set(storedDocumentPath('note.md'), document);
  }
  Y.applyUpdate(document, stageFileContent(Y.encodeStateAsUpdate(document), content));
}

async function canonicalText(active: LocalBrainRuntime): Promise<string> {
  const document = await load(active, storedDocumentPath('note.md'));
  try {
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

async function keptNotices(active: LocalBrainRuntime) {
  return (
    await active.project.db.query<{ id: number; detail: string | null }>(
      'SELECT id, detail FROM notice WHERE reason = ?',
      [KEPT_VERSION_NOTICE_REASON],
    )
  ).rows.map(keptVersionNoticeOf);
}

async function recordedFile(active: LocalBrainRuntime) {
  return (
    await active.project.db.query<{ file_identity: string | null; file_birth: string | null }>(
      'SELECT file_identity, file_birth FROM doc_mapping WHERE rel_path = ?',
      ['note.md'],
    )
  ).rows;
}

async function replaceOutside(note: string, content: string) {
  await writeFile(`${note}.swap`, content);
  await rename(`${note}.swap`, note);
  await changeAfterBirth(note);
  const replaced = await stat(note, { bigint: true });
  return {
    file_identity: `${replaced.dev}:${replaced.ino}`,
    file_birth: String(replaced.birthtimeNs),
  };
}

function git(folder: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd: folder,
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  ).toString();
}

function commitAll(folder: string): void {
  git(folder, 'init', '-q');
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', 'base');
}

test('an outside edit to a block the live document also changed is taken in before the agent write, both versions kept', async () => {
  const { active, note, heldPublication, heldIntake } = await open();
  heldPublication.add('note.md');
  heldIntake.add('note.md');
  await editLive(active, live);
  await writeFile(note, outside);

  const intake = await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000);

  expect(intake).toEqual({
    kind: 'taken-in',
    mergeOutcome: 'both-kept',
    keptBlocks: oneBlockKept,
    baseBytes: Buffer.byteLength(base),
    diskBytes: Buffer.byteLength(outside),
  });
  expect(await keptNotices(active)).toEqual([
    expect.objectContaining({
      kind: 'both_kept',
      documentPath: 'note.md',
      file: 'note.md',
      events: 1,
    }),
  ]);
  const merged = await canonicalText(active);
  expect(merged).toContain('Shared paragraph, edited here.');
  expect(merged).toContain('Shared paragraph, edited outside.');
  expect(residents.get(storedDocumentPath('note.md'))?.getText('source').toString()).toBe(merged);
});

test('an outside save that replaced the file is taken in before the agent write with the new file and its birth time', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  const replaced = await replaceOutside(note, outside);

  expect(
    await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000),
  ).toMatchObject({
    kind: 'taken-in',
    mergeOutcome: 'clean',
  });
  expect(await recordedFile(active)).toEqual([replaced]);
});

test('a held save asked to take in a file an outside save replaced records the new file and its birth time', async () => {
  const { active, note, heldPublication, heldIntake } = await open();
  heldPublication.add('note.md');
  heldIntake.add('note.md');
  const replaced = await replaceOutside(note, outside);

  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: 2000,
    }),
  ).toEqual({ saved: false, reason: 'held' });
  expect(await canonicalText(active)).toBe(outside);
  expect(await recordedFile(active)).toEqual([replaced]);
});

test('a file that still matches what was last saved, or a document that does not exist, has nothing to take in', async () => {
  const { active } = await open();

  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000)).toEqual({
    kind: 'none',
  });
  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('missing.md'), 2000)).toEqual(
    { kind: 'none' },
  );
  expect(await keptNotices(active)).toEqual([]);
});

test('an outside edit to a file another name hard-links is not taken in before the agent write until the link goes', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  await writeFile(note, outside);
  await link(note, `${note}.linked`);

  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000)).toEqual({
    kind: 'none',
  });
  expect(await canonicalText(active)).toBe(base);

  await unlink(`${note}.linked`);

  expect(
    await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000),
  ).toMatchObject({
    kind: 'taken-in',
    mergeOutcome: 'clean',
  });
  expect(await canonicalText(active)).toBe(outside);
});

test('a file that is not UTF-8 refuses the agent write instead of being taken in', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  await writeFile(note, Buffer.from([0xff, 0x61]));

  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000)).toEqual({
    kind: 'refused',
    reason: 'invalid-utf8',
  });
  expect(await canonicalText(active)).toBe(base);
});

test('a Git operation in progress defers the intake to the save', async () => {
  const { active, note, heldIntake } = await open((folder) => {
    git(folder, 'init', '-q');
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'base');
  });
  heldIntake.add('note.md');
  await writeFile(note, outside);
  const lock = join(note, '..', '.git', 'index.lock');
  await writeFile(lock, '');

  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000)).toEqual({
    kind: 'deferred',
  });
  expect(await canonicalText(active)).toBe(base);

  await rm(lock);
  expect(
    await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000),
  ).toMatchObject({
    kind: 'taken-in',
    mergeOutcome: 'clean',
  });
  expect(await canonicalText(active)).toBe(outside);
});

test('an intake hold keeps background passes from taking a file in, but not the agent-write intake', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  await writeFile(note, outside);

  await active.files.reconcile();
  await active.files.recheckDocuments([storedDocumentPath('note.md')]);
  expect(await canonicalText(active)).toBe(base);

  expect(
    await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000),
  ).toMatchObject({
    kind: 'taken-in',
    mergeOutcome: 'clean',
  });
  expect(await canonicalText(active)).toBe(outside);
});

test('settling after an agent write says the save is held while publication is held, and saves the file once it is not', async () => {
  const { active, note, heldPublication } = await open();
  heldPublication.add('note.md');
  await editLive(active, live);

  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: 2000,
    }),
  ).toEqual({ saved: false, reason: 'held' });
  expect(await readFile(note, 'utf8')).toBe(base);

  heldPublication.delete('note.md');
  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: 2000,
    }),
  ).toEqual({ saved: true });
  expect(await readFile(note, 'utf8')).toBe(live);
});

test('an outside edit that lands after the agent write is taken in at the save and reported', async () => {
  const { active, note, heldPublication, heldIntake } = await open();
  heldPublication.add('note.md');
  heldIntake.add('note.md');
  await editLive(active, live);
  await writeFile(note, outside);
  heldPublication.delete('note.md');

  const settle = await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
    intake: false,
    budgetMs: 2000,
  });

  expect(settle).toEqual({
    saved: true,
    atSave: {
      kind: 'taken-in',
      mergeOutcome: 'both-kept',
      keptBlocks: oneBlockKept,
      baseBytes: Buffer.byteLength(base),
      diskBytes: Buffer.byteLength(outside),
    },
  });
  const saved = await readFile(note, 'utf8');
  expect(saved).toContain('Shared paragraph, edited here.');
  expect(saved).toContain('Shared paragraph, edited outside.');
  expect(await canonicalText(active)).toBe(saved);
});

test('a save asked to take the file in reports what it took in', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  await writeFile(note, outside);

  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: true,
      budgetMs: 2000,
    }),
  ).toEqual({
    saved: true,
    atSave: {
      kind: 'taken-in',
      mergeOutcome: 'clean',
      baseBytes: Buffer.byteLength(base),
      diskBytes: Buffer.byteLength(outside),
    },
  });
  expect(await canonicalText(active)).toBe(outside);
});

test('an intake that waits past its budget answers deferred, and never takes the file in afterwards', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  await writeFile(note, outside);
  const { promise: running, resolve: started } = Promise.withResolvers<void>();
  let release!: () => void;
  const blocked = active.files.withFilesSettled(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        started();
      }),
  );
  await running;

  try {
    expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 50)).toEqual({
      kind: 'deferred',
    });
  } finally {
    release();
  }
  await blocked;
  await active.files.reconcile();
  expect(await canonicalText(active)).toBe(base);
  expect(await keptNotices(active)).toEqual([]);
});

test('a take-in that committed reports what it took in even when the live document cannot take the change', async () => {
  const { active, note, heldIntake, unreachableResidents } = await open();
  heldIntake.add('note.md');
  await writeFile(note, outside);
  unreachableResidents.add('note');

  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 2000)).toEqual({
    kind: 'taken-in',
    mergeOutcome: 'clean',
    baseBytes: Buffer.byteLength(base),
    diskBytes: Buffer.byteLength(outside),
  });
  expect(await canonicalText(active)).toBe(outside);
});

test('a settle still queued when its budget runs out answers late, and never takes the file in or saves afterwards', async () => {
  const { active, note, heldIntake } = await open();
  heldIntake.add('note.md');
  const { promise: running, resolve: started } = Promise.withResolvers<void>();
  let release!: () => void;
  const blocked = active.files.withFilesSettled(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
        started();
      }),
  );
  await running;
  await editLive(active, live);
  await writeFile(note, outside);

  try {
    expect(
      await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: true,
        budgetMs: 50,
      }),
    ).toEqual({ saved: false, reason: 'late' });
  } finally {
    release();
  }
  await blocked;
  expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('missing.md'), 2000)).toEqual(
    { kind: 'none' },
  );
  expect(await readFile(note, 'utf8')).toBe(outside);
  expect(await canonicalText(active)).toBe(live);
}, 15_000);

test('a settle during a Git operation answers fenced and leaves the file alone until the operation ends', async () => {
  const { active, note } = await open((folder) => {
    git(folder, 'init', '-q');
    git(folder, 'add', '-A');
    git(folder, 'commit', '-q', '-m', 'base');
  });
  await editLive(active, live);
  const lock = join(note, '..', '.git', 'index.lock');
  await writeFile(lock, '');

  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: 2000,
    }),
  ).toEqual({ saved: false, reason: 'fenced' });
  expect(await readFile(note, 'utf8')).toBe(base);

  await rm(lock);
  expect(
    await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
      intake: false,
      budgetMs: 2000,
    }),
  ).toEqual({ saved: true });
  expect(await readFile(note, 'utf8')).toBe(live);
});

test.each([
  [
    'a merge in progress',
    (folder: string): string => {
      commitAll(folder);
      const mergeHead = join(folder, '.git', 'MERGE_HEAD');
      writeFileSync(mergeHead, git(folder, 'rev-parse', 'HEAD'));
      return mergeHead;
    },
    { saved: false, reason: 'fenced' },
  ],
  [
    'a held index lock',
    (folder: string): string => {
      commitAll(folder);
      const lock = join(folder, '.git', 'index.lock');
      writeFileSync(lock, '');
      return lock;
    },
    { saved: false, reason: 'fenced' },
  ],
  [
    'a linked-worktree pointer whose target is gone',
    (folder: string): string => {
      const pointer = join(folder, '.git');
      writeFileSync(pointer, 'gitdir: ../missing-worktree-state\n');
      return pointer;
    },
    {
      saved: false,
      reason: 'branch-paused',
      pause: { kind: 'unreadable', path: '', lockedBranch: null, checkedOutBranch: null },
    },
  ],
] as const)(
  'a settle with %s already there at boot is held, and saves the write once Git is clear',
  async (_case, holdGit, heldSettle) => {
    let held = '';
    const { active, note } = await open(undefined, (folder) => {
      held = holdGit(folder);
    });
    await editLive(active, live);

    expect(
      await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 2000,
      }),
    ).toEqual(heldSettle);
    expect(await readFile(note, 'utf8')).toBe(base);

    await rm(held);
    expect(
      await active.files.settleAfterAgentWrite(storedDocumentPath('note.md'), {
        intake: false,
        budgetMs: 2000,
      }),
    ).toEqual({ saved: true });
    expect(await readFile(note, 'utf8')).toBe(live);
    expect(await canonicalText(active)).toBe(live);
  },
);

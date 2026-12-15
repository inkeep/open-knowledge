import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMachineId, processStartToken, readProcessStart } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  aliasClaimOwner,
  changeLocalAlias,
  LocalAliasesBusyError,
  readImportedMetadata,
  recordImportedBrain,
} from './brain-metadata.ts';

let brainsRoot: string;

beforeEach(async () => {
  brainsRoot = await mkdtemp(join(tmpdir(), 'ok-local-aliases-'));
});

afterEach(async () => {
  await rm(brainsRoot, { recursive: true, force: true });
});

async function importedBrain(folderName: string): Promise<string> {
  const brainId = randomUUID();
  await mkdir(join(brainsRoot, brainId), { recursive: true });
  await recordImportedBrain({
    projectsRoot: brainsRoot,
    projectId: brainId,
    contentRoot: join('/work', folderName),
  });
  return brainId;
}

async function settleAll<T>(operations: readonly Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(operations);
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === 'rejected' ? [outcome.reason] : [],
  );
  if (failures.length > 0) throw new AggregateError(failures, 'Alias operations failed');
  return outcomes.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
}

const currentAlias = (brainId: string) => readImportedMetadata(brainsRoot, brainId)?.alias;

function expectEveryCurrentAliasHeldByItsBrain(brainIds: readonly string[]) {
  const aliases = brainIds.map(currentAlias);
  expect(new Set(aliases).size).toBe(brainIds.length);
  for (const [index, brainId] of brainIds.entries()) {
    const alias = aliases[index];
    if (alias === undefined) throw new Error(`Expected ${brainId} to have an alias`);
    expect(aliasClaimOwner(brainsRoot, alias)).toBe(brainId);
  }
}

test('a brain’s local.json is written under brainId and projectId, and one holding brainId alone still reads', async () => {
  const notes = await importedBrain('notes');
  const file = join(brainsRoot, notes, 'local.json');
  const written = JSON.parse(readFileSync(file, 'utf8'));
  expect(written).toMatchObject({ version: 1, projectId: notes, brainId: notes, alias: 'notes' });
  writeFileSync(file, JSON.stringify({ version: 1, brainId: notes, alias: 'journal' }));
  expect(readImportedMetadata(brainsRoot, notes)).toEqual({
    version: 1,
    projectId: notes,
    alias: 'journal',
  });
  writeFileSync(file, JSON.stringify({ version: 1, brainId: randomUUID(), alias: 'journal' }));
  expect(readImportedMetadata(brainsRoot, notes)).toBeUndefined();
});

test('a new alias becomes the brain’s alias and its former alias still leads to it', async () => {
  const notes = await importedBrain('notes');
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).toEqual({
    kind: 'changed',
    alias: 'journal',
  });
  expect(currentAlias(notes)).toBe('journal');
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBe(notes);
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(notes);
});

test('changing to the alias the brain already has changes nothing', async () => {
  const notes = await importedBrain('notes');
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'notes' }),
  ).toEqual({
    kind: 'unchanged',
    alias: 'notes',
  });
  expect(currentAlias(notes)).toBe('notes');
});

test('the current alias of another brain is refused and neither brain changes', async () => {
  const notes = await importedBrain('notes');
  const journal = await importedBrain('journal');
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).toEqual({
    kind: 'taken',
  });
  expect(currentAlias(notes)).toBe('notes');
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBe(journal);
});

test.each(['', 'has space', '-leading', 'a/b', 'x'.repeat(129)])(
  'an alias that is not a valid local alias (%j) is refused',
  async (alias) => {
    const notes = await importedBrain('notes');
    expect(await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias })).toEqual({
      kind: 'invalid',
    });
    expect(currentAlias(notes)).toBe('notes');
  },
);

test('another brain’s current alias in a different case is refused, and an import of that name is suffixed', async () => {
  const upper = await importedBrain('Notes');
  const drafts = await importedBrain('drafts');
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: drafts, alias: 'notes' }),
  ).toEqual({
    kind: 'taken',
  });
  expect(currentAlias(drafts)).toBe('drafts');
  const lower = await importedBrain('notes');
  expect(currentAlias(lower)).not.toBe('notes');
  expect(currentAlias(lower)?.startsWith('notes-')).toBe(true);
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(upper);
  expectEveryCurrentAliasHeldByItsBrain([upper, drafts, lower]);
});

test('a former alias in a different case is taken over, leaving one claim for the name', async () => {
  const upper = await importedBrain('Notes');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: upper, alias: 'journal' });
  const drafts = await importedBrain('drafts');
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: drafts, alias: 'notes' }),
  ).toEqual({
    kind: 'changed',
    alias: 'notes',
  });
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(drafts);
  expect(aliasClaimOwner(brainsRoot, 'Notes')).toBe(drafts);
  const claims = await readdir(join(brainsRoot, '.aliases'));
  expect(claims.filter((claim) => claim.toLowerCase() === 'notes')).toHaveLength(1);
  expectEveryCurrentAliasHeldByItsBrain([upper, drafts]);
});

test('a selector that is not a local alias never reads a file outside the claims folder', async () => {
  const outside = randomUUID();
  await writeFile(join(brainsRoot, 'outside'), `${outside}\n`);
  await mkdir(join(brainsRoot, '.aliases'), { recursive: true });
  expect(aliasClaimOwner(brainsRoot, '../outside')).toBeUndefined();
  expect(aliasClaimOwner(brainsRoot, '.lock')).toBeUndefined();
});

test('another brain’s rename takes a former alias, which then leads to that brain', async () => {
  const notes = await importedBrain('notes');
  const drafts = await importedBrain('drafts');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: drafts, alias: 'notes' }),
  ).toEqual({
    kind: 'changed',
    alias: 'notes',
  });
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(drafts);
  expect(currentAlias(notes)).toBe('journal');
  expectEveryCurrentAliasHeldByItsBrain([notes, drafts]);
});

test('an import takes a former alias as its own name', async () => {
  const notes = await importedBrain('notes');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  const imported = await importedBrain('notes');
  expect(currentAlias(imported)).toBe('notes');
  expectEveryCurrentAliasHeldByItsBrain([notes, imported]);
});

test('a brain can take back its own former alias', async () => {
  const notes = await importedBrain('notes');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'notes' }),
  ).toEqual({
    kind: 'changed',
    alias: 'notes',
  });
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBe(notes);
  expectEveryCurrentAliasHeldByItsBrain([notes]);
});

test('an alias claimed by an import that has not recorded its name yet is not taken over', async () => {
  const notes = await importedBrain('notes');
  const importing = randomUUID();
  await mkdir(join(brainsRoot, '.aliases'), { recursive: true });
  await writeFile(join(brainsRoot, '.aliases', 'incoming'), `${importing}\n`);
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'incoming' }),
  ).toEqual({
    kind: 'taken',
  });
  expect(aliasClaimOwner(brainsRoot, 'incoming')).toBe(importing);
});

test('a rename and an import racing for one free alias leave each brain holding a distinct alias', async () => {
  for (let round = 0; round < 10; round++) {
    const notes = await importedBrain(`notes-${round}`);
    const renaming = changeLocalAlias({
      projectsRoot: brainsRoot,
      projectId: notes,
      alias: `shared-${round}`,
    });
    await settleAll<unknown>([renaming, importedBrain(`shared-${round}`)]);
    const renamed = await renaming;
    const owner = aliasClaimOwner(brainsRoot, `shared-${round}`);
    expect(renamed.kind === 'changed' ? owner === notes : owner !== notes).toBe(true);
  }
  const brains = (await readdir(brainsRoot)).filter((name) => !name.startsWith('.'));
  expectEveryCurrentAliasHeldByItsBrain(brains);
});

test('two brains racing to take one former alias leave exactly one holding it', async () => {
  for (let round = 0; round < 10; round++) {
    const former = await importedBrain(`former-${round}`);
    expect(
      await changeLocalAlias({
        projectsRoot: brainsRoot,
        projectId: former,
        alias: `moved-${round}`,
      }),
    ).toEqual({ kind: 'changed', alias: `moved-${round}` });
    const first = await importedBrain(`first-${round}`);
    const second = await importedBrain(`second-${round}`);
    const outcomes = await settleAll(
      [first, second].map((brainId) =>
        changeLocalAlias({
          projectsRoot: brainsRoot,
          projectId: brainId,
          alias: `former-${round}`,
        }),
      ),
    );
    expect(outcomes.filter((outcome) => outcome.kind === 'changed')).toHaveLength(1);
    expectEveryCurrentAliasHeldByItsBrain([former, first, second]);
  }
});

async function plantAliasLock(pid: number) {
  await mkdir(join(brainsRoot, '.aliases'), { recursive: true });
  const lock = join(brainsRoot, '.aliases', '.lock');
  await writeFile(
    lock,
    JSON.stringify({
      pid,
      hostname: hostname(),
      machineId: getMachineId(),
      startedAt: new Date().toISOString(),
      processStart: processStartToken(readProcessStart(pid)),
    }),
  );
  return lock;
}

function exitedPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  if (pid === undefined) throw new Error('Expected a pid for the exited child');
  return pid;
}

test('an alias change waiting on a live holder of the alias lock answers busy and changes nothing', async () => {
  const notes = await importedBrain('notes');
  await plantAliasLock(process.pid);
  expect(
    await changeLocalAlias({
      projectsRoot: brainsRoot,
      projectId: notes,
      alias: 'journal',
      lockWaitMs: 50,
    }),
  ).toEqual({ kind: 'busy' });
  expect(currentAlias(notes)).toBe('notes');
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBeUndefined();
});

test('an import shares the alias lock with renames and fails as busy while a live holder keeps it', async () => {
  await plantAliasLock(process.pid);
  const brainId = randomUUID();
  await mkdir(join(brainsRoot, brainId), { recursive: true });
  await expect(
    recordImportedBrain({
      projectsRoot: brainsRoot,
      projectId: brainId,
      contentRoot: '/work/notes',
      lockWaitMs: 50,
    }),
  ).rejects.toBeInstanceOf(LocalAliasesBusyError);
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBeUndefined();
});

test('an alias lock left by a process that exited is taken over and removed after the change', async () => {
  const notes = await importedBrain('notes');
  const lock = await plantAliasLock(exitedPid());
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).toEqual({
    kind: 'changed',
    alias: 'journal',
  });
  expect(existsSync(lock)).toBe(false);
});

test('changes leave nothing but alias claims under the claims folder', async () => {
  const notes = await importedBrain('notes');
  const drafts = await importedBrain('drafts');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: drafts, alias: 'notes' });
  expect((await readdir(join(brainsRoot, '.aliases'))).sort()).toEqual([
    'drafts',
    'journal',
    'notes',
  ]);
});

test('renames and imports racing over a few aliases keep every current alias held by its brain', async () => {
  const brains = await settleAll(['a', 'b', 'c'].map((name) => importedBrain(name)));
  const aliases = ['a', 'b', 'c', 'x', 'y'];
  await settleAll<unknown>([
    ...brains.flatMap((brainId, index) =>
      aliases.map((_, step) =>
        changeLocalAlias({
          projectsRoot: brainsRoot,
          projectId: brainId,
          alias: aliases[(index + step) % aliases.length] ?? 'a',
        }),
      ),
    ),
    importedBrain('x'),
    importedBrain('a'),
  ]);
  const all = (await readdir(brainsRoot)).filter((name) => !name.startsWith('.'));
  expectEveryCurrentAliasHeldByItsBrain(all);
});

const caseSensitiveFiles = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'ok-case-probe-'));
  try {
    writeFileSync(join(probe, 'a'), '');
    return !existsSync(join(probe, 'A'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

async function recordedBrain(alias: string): Promise<string> {
  const brainId = randomUUID();
  await mkdir(join(brainsRoot, brainId), { recursive: true });
  await writeFile(
    join(brainsRoot, brainId, 'local.json'),
    `${JSON.stringify({ version: 1, projectId: brainId, alias })}\n`,
  );
  await mkdir(join(brainsRoot, '.aliases'), { recursive: true });
  await writeFile(join(brainsRoot, '.aliases', alias), `${brainId}\n`);
  return brainId;
}

test.runIf(caseSensitiveFiles)(
  'a former alias is not taken while a case variant of it is another brain’s current alias',
  async () => {
    const upper = await recordedBrain('Notes');
    const lower = await recordedBrain('notes');
    expect(
      await changeLocalAlias({ projectsRoot: brainsRoot, projectId: lower, alias: 'journal' }),
    ).toEqual({
      kind: 'changed',
      alias: 'journal',
    });
    const other = await importedBrain('drafts');
    expect(
      await changeLocalAlias({ projectsRoot: brainsRoot, projectId: other, alias: 'notes' }),
    ).toEqual({
      kind: 'taken',
    });
    expect(
      await changeLocalAlias({ projectsRoot: brainsRoot, projectId: lower, alias: 'notes' }),
    ).toEqual({
      kind: 'taken',
    });
    expect(currentAlias(await importedBrain('notes'))).toMatch(/^notes-/);
    expect(aliasClaimOwner(brainsRoot, 'Notes')).toBe(upper);
    expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(lower);
  },
);

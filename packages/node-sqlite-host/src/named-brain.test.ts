import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/brain-discovery';
import * as storage from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createNamedBrain,
  NamedBrainConvertedError,
  NamedBrainExistsError,
  NamedBrainInvalidError,
  NamedBrainNotFoundError,
  openNamedBrain,
  readNamedBrainConversion,
} from './named-brain.ts';

const roots: string[] = [];

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'ok-named-project-'));
  roots.push(value);
  return value;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('named SQLite brains', () => {
  test('creates migrations and reopens a stable brain identity', async () => {
    const brainsRoot = join(await root(), 'new', 'projects');
    const created = await createNamedBrain('notes', { brainsRoot });
    const reopened = await openNamedBrain('notes', { brainsRoot });

    expect(existsSync(created.databasePath)).toBe(true);
    expect(reopened.brainId).toBe(created.brainId);
    expect(reopened.principal).toEqual(created.principal);
    expect(reopened.lockDir).toBe(created.directory);
    expect(readdirSync(created.directory).sort()).toEqual([
      'principal.json',
      'project.json',
      'project.sqlite',
    ]);
  });

  test('the default store creates brains under brains, and keeps opening and creating them in a projects store an earlier version made', async () => {
    vi.stubEnv('HOME', await root());
    const stateRoot = openKnowledgeUserHomeDir();
    const created = await createNamedBrain('notes');
    expect(created.directory).toBe(join(stateRoot, 'brains', 'notes'));
    expect((await openNamedBrain('notes')).brainId).toBe(created.brainId);

    await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));
    const reopened = await openNamedBrain('notes');
    const second = await createNamedBrain('journal');

    expect(reopened.brainId).toBe(created.brainId);
    expect(reopened.directory).toBe(join(stateRoot, 'projects', 'notes'));
    expect(second.directory).toBe(join(stateRoot, 'projects', 'journal'));
    expect(existsSync(join(stateRoot, 'brains'))).toBe(false);
  });

  test('reopens a brain whose stored principal predates local ids with the same uuid', async () => {
    const brainsRoot = join(await root(), 'projects');
    const created = await createNamedBrain('notes', { brainsRoot });
    const path = join(created.directory, 'principal.json');
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(
      path,
      JSON.stringify({ ...stored, id: 'principal-3f2504e0-4f89-41d3-9a0c-0305e82c3301' }),
    );

    const reopened = await openNamedBrain('notes', { brainsRoot });

    expect(reopened.principal.id).toBe('local-3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  });

  test('reopens a brain whose stored principal names its source git-config, as releases before snake_case wrote it, as git_config, and leaves the file as written', async () => {
    const brainsRoot = join(await root(), 'projects');
    const created = await createNamedBrain('notes', { brainsRoot });
    const path = join(created.directory, 'principal.json');
    const written = JSON.stringify({
      ...JSON.parse(readFileSync(path, 'utf8')),
      source: 'git-config',
    });
    writeFileSync(path, written);

    const reopened = await openNamedBrain('notes', { brainsRoot });

    expect(reopened.principal.source).toBe('git_config');
    expect(readFileSync(path, 'utf8')).toBe(written);
  });

  test.each([
    ['another date form', 'Thu, 01 Jan 2026 00:00:00 GMT', '2026-01-01T00:00:00.000Z'],
    ['a time with no zone', '2026-01-01T00:00:00', '1970-01-01T00:00:00.000Z'],
    ['a year past 9999', '+010000-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'],
    ['a blank value', '', '1970-01-01T00:00:00.000Z'],
    ['a value that is not a date', 'yesterday', '1970-01-01T00:00:00.000Z'],
  ])(
    'reopens a brain whose stored principal time is %s with its UTC instant, the same on every open',
    async (_case, recorded, answered) => {
      const brainsRoot = join(await root(), 'projects');
      const created = await createNamedBrain('notes', { brainsRoot });
      const path = join(created.directory, 'principal.json');
      writeFileSync(
        path,
        JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), created_at: recorded }),
      );

      const first = await openNamedBrain('notes', { brainsRoot });
      const second = await openNamedBrain('notes', { brainsRoot });

      expect(first.principal.createdAt).toBe(answered);
      expect(second.principal.createdAt).toBe(answered);
      expect(JSON.parse(readFileSync(path, 'utf8')).created_at).toBe(recorded);
    },
  );

  test('refuses a duplicate create and never creates an unknown open target', async () => {
    const brainsRoot = await root();
    await createNamedBrain('notes', { brainsRoot });

    await expect(createNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainExistsError,
    );
    await expect(openNamedBrain('missing', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainNotFoundError,
    );
    expect(existsSync(join(brainsRoot, 'missing'))).toBe(false);
  });

  test('a name an imported folder already holds is refused and leaves nothing behind', async () => {
    const brainsRoot = join(await root(), 'projects');
    const claims = join(brainsRoot, '.aliases');
    mkdirSync(claims, { recursive: true });
    writeFileSync(join(claims, 'notes'), '11111111-1111-4111-8111-111111111111\n');
    await expect(createNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainExistsError,
    );
    expect(existsSync(join(brainsRoot, 'notes'))).toBe(false);
  });

  test('removes a failed initialization so the brain name can be retried', async () => {
    const brainsRoot = await root();
    const failure = new Error('Migration failed');
    vi.spyOn(storage, 'applyLocalBrainMigrations').mockRejectedValueOnce(failure);

    await expect(createNamedBrain('notes', { brainsRoot })).rejects.toBe(failure);
    expect(existsSync(join(brainsRoot, 'notes'))).toBe(false);

    const created = await createNamedBrain('notes', { brainsRoot });
    expect(await openNamedBrain('notes', { brainsRoot })).toEqual(created);
  });

  test('a competing create cannot remove or publish the initializing brain', async () => {
    const brainsRoot = await root();
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const migrate = storage.applyLocalBrainMigrations;
    vi.spyOn(storage, 'applyLocalBrainMigrations').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await released.promise;
      return migrate(...args);
    });
    const pending = createNamedBrain('notes', { brainsRoot });
    await entered.promise;
    try {
      await expect(createNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
        NamedBrainExistsError,
      );
      await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
        NamedBrainNotFoundError,
      );
      expect(existsSync(join(brainsRoot, 'notes', 'project.sqlite'))).toBe(true);
    } finally {
      released.resolve();
    }
    const created = await pending;
    const database = readFileSync(created.databasePath);
    await expect(createNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainExistsError,
    );
    expect(await openNamedBrain('notes', { brainsRoot })).toEqual(created);
    expect(readFileSync(created.databasePath)).toEqual(database);
  });

  test.each(['', '.', '..', ' with-space', 'two words', 'a/b', 'a\\b', '../escape'])(
    'rejects unsafe brain name %j',
    async (name) => {
      await expect(createNamedBrain(name, { brainsRoot: await root() })).rejects.toBeInstanceOf(
        NamedBrainInvalidError,
      );
    },
  );

  test('refuses to recreate a missing database', async () => {
    const brainsRoot = await root();
    const brain = await createNamedBrain('notes', { brainsRoot });
    await rm(brain.databasePath);
    await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainInvalidError,
    );
    expect(existsSync(brain.databasePath)).toBe(false);
  });

  test('refuses to recreate a damaged persisted principal', async () => {
    const brainsRoot = await root();
    const brain = await createNamedBrain('notes', { brainsRoot });
    writeFileSync(join(brain.directory, 'principal.json'), '{', 'utf8');

    await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
      NamedBrainInvalidError,
    );
    expect(readFileSync(join(brain.directory, 'project.json'), 'utf8')).toContain(brain.brainId);
  });

  test.each([
    ['a brn_ id', 'brn_01h455vb4pex5vsknk084sn02q'],
    ['an uppercase uuid', '6C1F7A0E-1111-4222-8333-444455556666'],
    ['an opaque id', 'Atlas_V2'],
  ])('reopens a brain whose metadata stores %s and preserves the id', async (_label, brainId) => {
    const brainsRoot = await root();
    const brain = await createNamedBrain('notes', { brainsRoot });
    const metadataPath = join(brain.directory, 'project.json');
    writeFileSync(
      metadataPath,
      JSON.stringify({ ...JSON.parse(readFileSync(metadataPath, 'utf8')), projectId: brainId }),
    );

    expect((await openNamedBrain('notes', { brainsRoot })).brainId).toBe(brainId);
  });

  test.each([
    ['converting', true],
    ['converted', false],
  ] as const)(
    'a %s brain refuses to open, and opens while converting only when allowed',
    async (state, opensWhenAllowed) => {
      const brainsRoot = await root();
      const brain = await createNamedBrain('notes', { brainsRoot });
      const metadataPath = join(brain.directory, 'project.json');
      const conversion = {
        state,
        projectUrl: 'https://example.test/projects/notes',
        cloudProjectId: 'cloud-notes',
        attemptId: 'attempt-1',
        at: '2026-10-17T00:00:00.000Z',
      };
      writeFileSync(
        metadataPath,
        JSON.stringify({
          ...JSON.parse(readFileSync(metadataPath, 'utf8')),
          version: 2,
          conversion,
        }),
      );

      expect(await readNamedBrainConversion('notes', { brainsRoot })).toEqual(conversion);
      await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
        NamedBrainConvertedError,
      );
      const allowed = openNamedBrain('notes', { brainsRoot, allowConverting: true });
      if (opensWhenAllowed) expect((await allowed).brainId).toBe(brain.brainId);
      else await expect(allowed).rejects.toMatchObject({ code: 'project-converted', conversion });
    },
  );
});

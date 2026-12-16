import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type BrainDirectoryIdentity,
  readBrainDirectoryIdentity,
} from './brain-directory-identity.ts';
import { probeCaseInsensitiveTmp } from './case-insensitive-tmp.test-helper.ts';
import { markBrainConverted, markBrainConverting, readBrainConversion } from './conversion.ts';
import { conversionRecordPath } from './conversion-read.ts';
import {
  backfillLocalBrainMetadata,
  checkLocalBrainFolder,
  type DiscoverLocalBrainsOptions,
  discoverLocalBrains,
  lookupFolderOwner,
  lookupLocalBrain,
} from './discovery.ts';
import { BrainFolderCopyError } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath, readBrainLocatorSync, UnsafeBrainMetadataError } from './locator.ts';
import { openLocalBrain } from './open.ts';
import { brainDatabasePath } from './state-root.ts';

const UNSAFE_BRAIN_ID = 'legacy/brain';

let base: string;
let home: string;
let stateRoot: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-owner-')));
  home = join(base, 'home');
  await mkdir(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  stateRoot = join(home, '.openknowledge-cloud');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

async function folderWithNote(...segments: string[]): Promise<string> {
  const folder = join(base, ...segments);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  return folder;
}

async function importedBrain(folder: string): Promise<string> {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  const { projectId: brainId } = brain;
  brain.close();
  return brainId;
}

function ask(folder: string, options: DiscoverLocalBrainsOptions = {}) {
  return lookupFolderOwner(folder, { stateRoot, ...options });
}

function cloudBrainAddress(): string {
  return `https://cloud.example.com/brains/${randomUUID()}`;
}

interface Connection {
  readonly projectUrl: string;
  readonly folder: string;
}

async function writeFolderSyncList(
  live: readonly Connection[],
  turnedOff: readonly Connection[] = [],
  root: string = stateRoot,
): Promise<void> {
  const registry = {
    version: 1,
    imported: true,
    carried: false,
    bindings: live.map((connection) => ({ ...connection, principalId: null })),
    retired: turnedOff.map((connection) => ({
      ...connection,
      principalId: null,
      stateDir: join(root, 'custody', randomUUID()),
      workspaceId: randomUUID(),
      retiredAt: 1_700_000_000_000,
      cause: 'turned-off',
    })),
  };
  await mkdir(join(root, 'background'), { recursive: true });
  await writeFile(
    join(root, 'background', 'folder-bindings.json'),
    `${JSON.stringify(registry, null, 2)}\n`,
  );
}

function directorySecondPart({ birth, device, volumeUuid }: Omit<BrainDirectoryIdentity, 'path'>) {
  switch (process.platform) {
    case 'linux':
      return birth;
    case 'darwin':
      return volumeUuid;
    case 'win32':
      return device === '0' ? null : device;
    default:
      return null;
  }
}

test.each([
  { channel: 'cloud', inside: false },
  { channel: 'cloud', inside: true },
  { channel: 'stable', inside: false },
  { channel: 'beta', inside: false },
])(
  '$channel checks the recorded directory before and after replacement (inside product home: $inside)',
  async ({ channel, inside }) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const folder = inside
      ? await folderWithNote('home', '.openknowledge-cloud', 'notes')
      : await folderWithNote('notes');
    const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
    const { projectId } = brain;
    const {
      rows: [recorded],
    } = await brain.db
      .query<Omit<BrainDirectoryIdentity, 'path'>>(
        `SELECT root_inode AS inode, root_device AS device, root_volume_uuid AS volumeUuid,
                root_birth_ns AS birth FROM local_import_manifests`,
      )
      .finally(() => brain.close());
    assert(recorded, 'Expected the imported directory identity in the manifest');
    const external = !inside;
    expect(brainStateRoot(folder) !== folder).toBe(external);
    const check = () => checkLocalBrainFolder(projectId, { stateRoot });
    const recordedSecondPart = directorySecondPart(recorded);
    const expectRecordedFolder = async () => {
      const current = readBrainDirectoryIdentity(await identifyRoot(folder));
      const currentSecondPart = directorySecondPart(current);
      const directoryIdentity =
        recordedSecondPart === null
          ? 'same-without-second-part'
          : currentSecondPart === null
            ? 'cannot-tell'
            : 'full-match';
      expect(check()).toEqual({
        kind: 'present',
        contentRoot: folder,
        directoryIdentity,
        identity: {
          device: current.device,
          inode: current.inode,
          birth: String((await lstat(folder, { bigint: true })).birthtimeNs),
        },
      });
    };
    const away = join(base, 'away');
    await expectRecordedFolder();
    await rename(folder, away);
    expect(check()).toEqual({ kind: 'missing', contentRoot: folder });
    await rename(away, folder);
    await expectRecordedFolder();

    await rename(folder, away);
    await mkdir(folder);
    const current = readBrainDirectoryIdentity(await identifyRoot(folder));
    expect(current.inode).not.toBe(recorded.inode);
    expect(check()).toEqual({ kind: 'changed', contentRoot: folder });
  },
);

test('a reused inode cannot associate an external locator with a different directory', async ({
  skip,
}) => {
  const folder = await folderWithNote('notes');
  const current = readBrainDirectoryIdentity(await identifyRoot(folder));
  if (directorySecondPart(current) === null) skip();
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot });
  const { projectId } = brain;
  try {
    await backfillLocalBrainMetadata({ stateRoot });
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({ projectId, kind: 'imported' }),
    ]);
    await brain.db.query(
      'UPDATE local_import_manifests SET root_device = ?, root_volume_uuid = ?, root_birth_ns = ?',
      [String(BigInt(current.device) + 1n), randomUUID(), '1'],
    );
  } finally {
    brain.close();
  }

  expect(checkLocalBrainFolder(projectId, { stateRoot })).toEqual({
    kind: 'changed',
    contentRoot: folder,
  });
  expect(discoverLocalBrains({ stateRoot })).toEqual([
    expect.objectContaining({ projectId, kind: 'unavailable', reason: 'folder-changed' }),
  ]);
  expect(await ask(folder)).toEqual({ kind: 'untied', asked: folder });
});

describe('lookupFolderOwner', () => {
  test("a folder nothing here owns is untied, the folder holding a brain's folder included", async () => {
    const notes = await folderWithNote('notes');
    const brainId = await importedBrain(notes);
    const plain = await folderWithNote('plain');

    expect(await ask(notes)).toEqual({
      kind: 'local-brain',
      projectId: brainId,
      folder: notes,
      asked: notes,
    });
    expect(await ask(plain)).toEqual({ kind: 'untied', asked: plain });
    expect(await ask(base)).toEqual({ kind: 'untied', asked: base });

    const link = join(base, 'plain-link');
    await symlink(plain, link, 'junction');
    expect(await ask(link)).toEqual({ kind: 'untied', asked: plain });
  });

  async function nameBrainInRecords(folder: string, brainId: string): Promise<string[]> {
    const imports = join(stateRoot, 'imports');
    const records = [
      brainLocatorPath(folder),
      ...(await readdir(imports))
        .filter((name) => name.endsWith('.json'))
        .map((name) => join(imports, name)),
    ];
    for (const record of records) {
      const recorded = JSON.parse(await readFile(record, 'utf8')) as Record<string, unknown>;
      await writeFile(record, JSON.stringify({ ...recorded, projectId: brainId }));
    }
    return records;
  }

  test('a folder whose brain records name a brain ID this version does not accept answers the refusal the person sees, naming the records to delete, for the folder and a folder inside it', async () => {
    const earlier = await folderWithNote('earlier');
    await importedBrain(earlier);
    const records = await nameBrainInRecords(earlier, UNSAFE_BRAIN_ID);
    const inside = join(earlier, 'drafts');
    await mkdir(inside);

    for (const asked of [earlier, inside]) {
      const owner = await ask(asked);
      expect(owner).toEqual({
        kind: 'refused',
        message: expect.stringContaining('was made by an earlier version of OpenKnowledge'),
      });
      expect(owner.kind === 'refused' ? owner.message : undefined).toContain(
        `delete ${records.join(' and ')}, then open the folder again`,
      );
      expect(owner.kind === 'refused' ? owner.message : undefined).toContain(
        'comments and page history from the earlier brain do not',
      );
    }
  });

  test('a folder whose brain records only an unfinished move, with a brain ID this version does not accept, answers the earlier-version refusal naming its brain records', async () => {
    const halfMoved = await folderWithNote('half-moved');
    await importedBrain(halfMoved);
    await markBrainConverting(halfMoved, {
      stateRoot,
      projectUrl: cloudBrainAddress(),
      cloudProjectId: randomUUID(),
      attemptId: randomUUID(),
    });
    const moveRecord = conversionRecordPath(stateRoot, halfMoved);
    const recordedMove = JSON.parse(await readFile(moveRecord, 'utf8')) as Record<string, unknown>;
    await writeFile(
      moveRecord,
      JSON.stringify({ ...recordedMove, localProjectId: UNSAFE_BRAIN_ID }),
    );
    const records = await nameBrainInRecords(halfMoved, UNSAFE_BRAIN_ID);

    const owner = await ask(halfMoved);

    expect(owner).toEqual({
      kind: 'refused',
      message: expect.stringContaining('was made by an earlier version of OpenKnowledge'),
    });
    expect(owner.kind === 'refused' ? owner.message : undefined).toContain(
      `delete ${records.join(' and ')}, then open the folder again`,
    );
  });

  test.each([UNSAFE_BRAIN_ID, 'opaque-brain-id'])(
    'a folder with a completed move and no database for %j answers where the brain moved',
    async (brainId) => {
      const moved = await folderWithNote('moved-earlier');
      await importedBrain(moved);
      const brainUrl = cloudBrainAddress();
      await markBrainConverted(moved, {
        stateRoot,
        projectUrl: brainUrl,
        cloudProjectId: randomUUID(),
        attemptId: randomUUID(),
      });
      await rm(join(stateRoot, 'converted'), { recursive: true, force: true });
      await nameBrainInRecords(moved, brainId);

      const owner = await ask(moved);

      expect(owner).toEqual({
        kind: 'refused',
        message: `${moved} moved to OpenKnowledge Cloud: ${brainUrl}`,
      });
    },
  );

  test("a local brain's folder, and a folder inside it, answer that brain and the brain's folder as a real path", async () => {
    const notes = await folderWithNote('notes');
    const brainId = await importedBrain(notes);
    const nested = join(notes, 'projects', 'q4');
    await mkdir(nested, { recursive: true });
    const link = join(base, 'linked-notes');
    await symlink(notes, link, 'junction');

    const brain = { kind: 'local-brain', projectId: brainId, folder: notes };
    expect(await ask(notes)).toEqual({ ...brain, asked: notes });
    expect(await ask(nested)).toEqual({ ...brain, asked: nested });
    expect(await ask(join(link, 'projects'))).toEqual({
      ...brain,
      asked: join(notes, 'projects'),
    });
  });

  test("a copy of a brain's folder that keeps the brain's record inside it is not that brain while the original stays in place, and the original still is", async () => {
    const insideTheProductHome = join(stateRoot, 'notebooks');
    const notes = join(insideTheProductHome, 'notes');
    await mkdir(notes, { recursive: true });
    await writeFile(join(notes, 'note.md'), '# Note\n');
    const brainId = await importedBrain(notes);
    const copy = join(insideTheProductHome, 'notes-copy');
    await cp(notes, copy, { recursive: true });

    await expect(openLocalBrain({ projectDir: copy, folder: copy, stateRoot })).rejects.toThrow(
      BrainFolderCopyError,
    );
    expect(await ask(copy)).toEqual({ kind: 'untied', asked: copy });
    expect(await ask(notes)).toEqual({
      kind: 'local-brain',
      projectId: brainId,
      folder: notes,
      asked: notes,
    });
  });

  test("below a home folder whose own .openknowledge is a link elsewhere, each folder gets its own answer, the home folder's included", async () => {
    const elsewhere = join(base, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, join(home, '.openknowledge'), 'junction');
    const notes = await folderWithNote('home', 'notes');
    const brainId = await importedBrain(notes);
    const inside = join(notes, 'inside');
    await mkdir(inside);
    const team = await folderWithNote('home', 'team');
    const brainUrl = cloudBrainAddress();
    await writeFolderSyncList([{ projectUrl: brainUrl, folder: team }]);
    const plain = await folderWithNote('home', 'plain');

    expect(() => readBrainLocatorSync(home, LOCATOR_VERSION_CEILING)).toThrow(
      UnsafeBrainMetadataError,
    );
    expect(await ask(plain)).toEqual({ kind: 'untied', asked: plain });
    expect(await ask(home)).toEqual({ kind: 'untied', asked: home });
    expect(await ask(inside)).toEqual({
      kind: 'local-brain',
      projectId: brainId,
      folder: notes,
      asked: inside,
    });
    expect(await ask(team)).toEqual({
      kind: 'cloud-folder',
      projectUrl: brainUrl,
      folder: team,
      asked: team,
    });
  });

  test('a brain whose first import has not finished answers for its folder', async () => {
    const drafting = await folderWithNote('drafting');
    const unfinished = await openLocalBrain({
      projectDir: drafting,
      folder: drafting,
      stateRoot,
      checkFirstImportLater: true,
    });
    const { projectId: brainId } = unfinished;
    unfinished.close();

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({ projectId: brainId, reason: 'import-incomplete' }),
    ]);
    expect(await ask(drafting)).toEqual({
      kind: 'local-brain',
      projectId: brainId,
      folder: drafting,
      asked: drafting,
    });
  });

  test("a live synced folder, and a folder inside it, answer the Cloud brain's address and the synced folder, and a turned-off connection answers nothing", async () => {
    const team = await folderWithNote('team');
    const inbox = join(team, 'inbox');
    await mkdir(inbox);
    const kept = await folderWithNote('kept');
    const brainUrl = cloudBrainAddress();
    await writeFolderSyncList(
      [{ projectUrl: brainUrl, folder: team }],
      [{ projectUrl: cloudBrainAddress(), folder: kept }],
    );

    const link = join(base, 'team-link');
    await symlink(team, link, 'junction');

    const synced = { kind: 'cloud-folder', projectUrl: brainUrl, folder: team };
    expect(await ask(team)).toEqual({ ...synced, asked: team });
    expect(await ask(inbox)).toEqual({ ...synced, asked: inbox });
    expect(await ask(link)).toEqual({ ...synced, asked: team });
    expect(await ask(join(link, 'inbox'))).toEqual({ ...synced, asked: inbox });
    expect(await ask(kept)).toEqual({ kind: 'untied', asked: kept });
  });

  test('when a synced folder and a local brain both contain the folder, the nearer one answers', async () => {
    const team = await folderWithNote('team');
    const drafts = await folderWithNote('team', 'drafts');
    const draftsId = await importedBrain(drafts);
    const week = join(drafts, 'week');
    const shared = join(team, 'shared');
    const archive = await folderWithNote('archive');
    const archiveId = await importedBrain(archive);
    const synced = await folderWithNote('archive', 'synced');
    const syncedInbox = join(synced, 'inbox');
    const old = join(archive, 'old');
    for (const folder of [week, shared, syncedInbox, old]) await mkdir(folder);
    const teamUrl = cloudBrainAddress();
    const syncedUrl = cloudBrainAddress();
    await writeFolderSyncList([
      { projectUrl: teamUrl, folder: team },
      { projectUrl: syncedUrl, folder: synced },
    ]);

    expect(await ask(week)).toEqual({
      kind: 'local-brain',
      projectId: draftsId,
      folder: drafts,
      asked: week,
    });
    expect(await ask(shared)).toEqual({
      kind: 'cloud-folder',
      projectUrl: teamUrl,
      folder: team,
      asked: shared,
    });
    expect(await ask(syncedInbox)).toEqual({
      kind: 'cloud-folder',
      projectUrl: syncedUrl,
      folder: synced,
      asked: syncedInbox,
    });
    expect(await ask(old)).toEqual({
      kind: 'local-brain',
      projectId: archiveId,
      folder: archive,
      asked: old,
    });
  });

  test('a brain that moved to the Cloud answers the synced folder while its connection is live, and the local brain once it is turned off', async () => {
    const moved = await folderWithNote('moved');
    const brainId = await importedBrain(moved);
    const brainUrl = cloudBrainAddress();
    await markBrainConverted(moved, {
      stateRoot,
      projectUrl: brainUrl,
      cloudProjectId: randomUUID(),
      attemptId: randomUUID(),
    });
    expect(await readBrainConversion(moved, { stateRoot })).toEqual(
      expect.objectContaining({ state: 'converted', localProjectId: brainId }),
    );

    await writeFolderSyncList([{ projectUrl: brainUrl, folder: moved }]);
    expect(await ask(moved)).toEqual({
      kind: 'cloud-folder',
      projectUrl: brainUrl,
      folder: moved,
      asked: moved,
    });

    await writeFolderSyncList([], [{ projectUrl: brainUrl, folder: moved }]);
    expect(await ask(moved)).toEqual({
      kind: 'local-brain',
      projectId: brainId,
      folder: moved,
      asked: moved,
    });
  });

  test.runIf(probeCaseInsensitiveTmp())(
    'on a disk that ignores letter case, a folder asked by another spelling answers its brain with the spelling on disk',
    async () => {
      const notes = await folderWithNote('Notes');
      const brainId = await importedBrain(notes);
      await mkdir(join(notes, 'Deep'));

      const brain = { kind: 'local-brain', projectId: brainId, folder: notes };
      expect(await ask(join(base, 'NOTES'))).toEqual({ ...brain, asked: notes });
      expect(await ask(join(base, 'notes', 'deep'))).toEqual({
        ...brain,
        asked: join(notes, 'Deep'),
      });
    },
  );

  test("folder sync's list is read from the state root the question is given, and from nowhere else", async () => {
    const team = await folderWithNote('team');
    const other = await folderWithNote('other');
    const givenRoot = join(base, 'given-root');
    const givenUrl = cloudBrainAddress();
    await writeFolderSyncList([{ projectUrl: cloudBrainAddress(), folder: team }]);
    await writeFolderSyncList([{ projectUrl: givenUrl, folder: other }], [], givenRoot);

    expect(await ask(team, { stateRoot: givenRoot })).toEqual({ kind: 'untied', asked: team });
    expect(await ask(other, { stateRoot: givenRoot })).toEqual({
      kind: 'cloud-folder',
      projectUrl: givenUrl,
      folder: other,
      asked: other,
    });
  });

  describe('a folder whose owner cannot be told answers unreadable with the cause', () => {
    test("folder sync's list exists and cannot be read as a list, while a missing or empty list means nothing syncs the folder", async () => {
      const notes = await folderWithNote('notes');
      const brainId = await importedBrain(notes);
      const plain = await folderWithNote('plain');
      const list = join(stateRoot, 'background', 'folder-bindings.json');
      await mkdir(join(stateRoot, 'background'), { recursive: true });

      expect(await ask(plain)).toEqual({ kind: 'untied', asked: plain });
      await writeFolderSyncList([]);
      expect(await ask(plain)).toEqual({ kind: 'untied', asked: plain });

      await writeFile(list, '{"version": 1, "bindings": [');
      for (const folder of [plain, notes])
        expect(await ask(folder)).toEqual({
          kind: 'unreadable',
          detail: expect.stringContaining(list),
        });

      await writeFile(list, '[]');
      expect(await ask(plain)).toEqual({
        kind: 'unreadable',
        detail: expect.stringContaining(list),
      });

      await rm(list);
      expect(await ask(notes)).toEqual({
        kind: 'local-brain',
        projectId: brainId,
        folder: notes,
        asked: notes,
      });
    });

    test('a path that leads to no folder, whether nothing is there or a file is', async () => {
      const notes = await folderWithNote('notes');

      expect(await ask(join(base, 'gone'))).toEqual({
        kind: 'unreadable',
        detail: expect.stringContaining('ENOENT'),
      });
      expect(await ask(join(notes, 'note.md'))).toEqual({
        kind: 'unreadable',
        detail: expect.stringContaining('not a folder'),
      });
    });

    test('a brain whose database a newer release wrote, asked from its folder and from inside it', async () => {
      const notes = await folderWithNote('notes');
      const brainId = await importedBrain(notes);
      const inside = join(notes, 'inside');
      await mkdir(inside);
      await writtenByNewerRelease(brainId);

      const unreadable = {
        kind: 'unreadable',
        detail: expect.stringContaining('newer OpenKnowledge version'),
      };
      expect(await ask(notes)).toEqual(unreadable);
      expect(await ask(inside)).toEqual(unreadable);
    });

    test('a brain whose database cannot be opened because the packaged SQLite binding was refused', async () => {
      const notes = await folderWithNote('notes');
      await importedBrain(notes);

      expect(await ask(notes, { nativeBindingRoot: join(base, 'no-binding-here') })).toEqual({
        kind: 'unreadable',
        detail: expect.stringContaining('SQLite binding was refused'),
      });
    });
  });

  test('the question, the lookup by id and the folder check agree for each state of a brain', async () => {
    const world = await brainsInEveryState();
    const local = (brainId: string, folder: string) => ({
      kind: 'local-brain',
      projectId: brainId,
      folder,
      asked: folder,
    });
    const found = (brainId: string, contentRoot: string) => ({
      kind: 'imported',
      projectId: brainId,
      contentRoot,
    });
    const present = (contentRoot: string) => ({
      kind: 'present',
      contentRoot,
      identity: {
        device: expect.any(String),
        inode: expect.any(String),
        birth: expect.any(String),
      },
      directoryIdentity: expect.stringMatching(/^(full-match|same-without-second-part)$/),
    });
    const unreadable = { kind: 'unreadable', detail: expect.any(String) };
    const rows = [
      {
        state: 'imported',
        brain: world.imported,
        check: present(world.imported.folder),
        lookup: found(world.imported.projectId, world.imported.folder),
        question: local(world.imported.projectId, world.imported.folder),
      },
      {
        state: 'first import not finished',
        brain: world.importing,
        check: present(world.importing.folder),
        lookup: found(world.importing.projectId, world.importing.folder),
        question: local(world.importing.projectId, world.importing.folder),
      },
      {
        state: 'moved to the Cloud, connection turned off',
        brain: world.movedTurnedOff,
        check: present(world.movedTurnedOff.folder),
        lookup: found(world.movedTurnedOff.projectId, world.movedTurnedOff.folder),
        question: local(world.movedTurnedOff.projectId, world.movedTurnedOff.folder),
      },
      {
        state: 'moved to the Cloud, connection live, so the live connection answers',
        brain: world.movedLive,
        check: present(world.movedLive.folder),
        lookup: found(world.movedLive.projectId, world.movedLive.folder),
        question: {
          kind: 'cloud-folder',
          projectUrl: world.movedLiveUrl,
          folder: world.movedLive.folder,
          asked: world.movedLive.folder,
        },
      },
      {
        state: 'its folder moved away',
        brain: world.folderGone,
        check: { kind: 'missing', contentRoot: world.folderGone.folder },
        lookup: found(world.folderGone.projectId, world.folderGone.folder),
        question: unreadable,
      },
      {
        state: 'what was recorded in its folder cannot be read',
        brain: world.markerUnreadable,
        check: {
          kind: 'unreadable',
          contentRoot: world.markerUnreadable.folder,
          detail: expect.any(String),
        },
        lookup: found(world.markerUnreadable.projectId, world.markerUnreadable.folder),
        question: unreadable,
      },
      {
        state: 'its database written by a newer release',
        brain: world.newerDatabase,
        check: { kind: 'no-folder' },
        lookup: unreadable,
        question: unreadable,
      },
    ];

    for (const { state, brain, check, lookup, question } of rows)
      expect({
        state,
        check: checkLocalBrainFolder(brain.projectId, { stateRoot }),
        lookup: lookupLocalBrain(brain.projectId, { stateRoot }),
        question: await ask(brain.folder),
      }).toEqual({ state, check, lookup, question });
  });

  test("an ask changes nothing in the folders or the state root, and adds nothing but SQLite's own -wal and -shm files beside a brain's database", async () => {
    const world = await brainsInEveryState();
    const team = await folderWithNote('team');
    const plain = await folderWithNote('plain');
    await writeFolderSyncList(
      [
        { projectUrl: world.movedLiveUrl, folder: world.movedLive.folder },
        { projectUrl: cloudBrainAddress(), folder: team },
      ],
      [{ projectUrl: world.movedTurnedOffUrl, folder: world.movedTurnedOff.folder }],
    );
    const inside = join(world.imported.folder, 'inside');
    await mkdir(inside);
    const brains = Object.values(world).flatMap((value) =>
      typeof value === 'string' ? [] : [value],
    );
    const databases = brains.map(({ projectId: brainId }) =>
      relative(base, brainDatabasePath(stateRoot, brainId)),
    );
    const sideFiles = new Set(
      databases.flatMap((database) => [`${database}-wal`, `${database}-shm`]),
    );
    const before = await contentsOf(base);

    for (const folder of [
      plain,
      team,
      inside,
      join(base, 'gone'),
      join(plain, 'note.md'),
      ...brains.map(({ folder }) => folder),
    ])
      await ask(folder);
    await ask(world.imported.folder, { nativeBindingRoot: join(base, 'no-binding-here') });

    const after = await contentsOf(base);
    const withoutAddedSideFiles = Object.fromEntries(
      Object.entries(after).filter(([entry]) => entry in before || !sideFiles.has(entry)),
    );
    expect(withoutAddedSideFiles).toEqual(before);
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([
        ...databases,
        relative(base, join(stateRoot, 'background', 'folder-bindings.json')),
        relative(base, join(world.imported.folder, 'note.md')),
      ]),
    );
  });
});

async function writtenByNewerRelease(brainId: string): Promise<void> {
  const db = openNodeSqliteDb(brainDatabasePath(stateRoot, brainId));
  await db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
    'a-later-release',
    Number.MAX_SAFE_INTEGER,
  ]);
  db.close();
}

interface Brain {
  readonly projectId: string;
  readonly folder: string;
}

async function brainIn(name: string): Promise<Brain> {
  const folder = await folderWithNote(name);
  return { projectId: await importedBrain(folder), folder };
}

async function movedToCloud(name: string): Promise<{ brain: Brain; projectUrl: string }> {
  const brain = await brainIn(name);
  const brainUrl = cloudBrainAddress();
  await markBrainConverted(brain.folder, {
    stateRoot,
    projectUrl: brainUrl,
    cloudProjectId: randomUUID(),
    attemptId: randomUUID(),
  });
  return { brain, projectUrl: brainUrl };
}

async function brainsInEveryState() {
  const imported = await brainIn('imported');
  const importingFolder = await folderWithNote('importing');
  const unfinished = await openLocalBrain({
    projectDir: importingFolder,
    folder: importingFolder,
    stateRoot,
    checkFirstImportLater: true,
  });
  const importing = { projectId: unfinished.projectId, folder: importingFolder };
  unfinished.close();
  const live = await movedToCloud('moved-live');
  const turnedOff = await movedToCloud('moved-turned-off');
  await writeFolderSyncList(
    [{ projectUrl: live.projectUrl, folder: live.brain.folder }],
    [{ projectUrl: turnedOff.projectUrl, folder: turnedOff.brain.folder }],
  );
  const folderGone = await brainIn('gone-away');
  await rename(folderGone.folder, join(base, 'moved-elsewhere'));
  const newerDatabase = await brainIn('newer-database');
  await writtenByNewerRelease(newerDatabase.projectId);
  const markerUnreadable = await brainIn('marker-unreadable');
  await writeFile(brainLocatorPath(markerUnreadable.folder), '{');
  return {
    imported,
    importing,
    movedLive: live.brain,
    movedLiveUrl: live.projectUrl,
    movedTurnedOff: turnedOff.brain,
    movedTurnedOffUrl: turnedOff.projectUrl,
    folderGone,
    newerDatabase,
    markerUnreadable,
  };
}

async function contentsOf(root: string): Promise<Record<string, string>> {
  const contents: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    contents[relative(root, path)] = entry.isFile()
      ? createHash('sha256')
          .update(await readFile(path))
          .digest('hex')
      : entry.isSymbolicLink()
        ? `link to ${await readlink(path)}`
        : entry.isDirectory()
          ? 'folder'
          : 'other';
  }
  return contents;
}

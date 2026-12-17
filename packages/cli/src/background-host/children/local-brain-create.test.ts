import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainLockDir, hasExternalBrainState } from '@inkeep/openknowledge-core/brain-discovery';
import type {
  BrainServerStartFailure,
  CreateLocalBrainRequest,
} from '@inkeep/openknowledge-core/server';
import type { FolderOwnerLookup, LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  type FolderPreparationDeps,
  prepareBrainFolder,
  undoBrainFolder,
} from '../../brain-checks/brain-folder-preparation.ts';
import type { CheckedBrain } from '../../brain-checks/questions.ts';
import {
  createLocalBrainCreator,
  type LocalBrainCreateEvent,
  type LocalBrainCreatorOptions,
} from './local-brain-create.ts';
import type { AgentFolderOpen } from './supervisor.ts';

const BRAIN_ID = '6f1c2a9e-3b7d-4c5e-9a1f-2d3e4f5a6b7c';
const OTHER_ID = '0b9d6c3a-1e2f-4a5b-8c7d-9e0f1a2b3c4d';

let root: string;

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-create-')));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function imported(brainId: string, contentRoot: string, extra: { name?: string } = {}) {
  return {
    kind: 'imported',
    scope: 'this-device',
    alias: contentRoot.split('/').at(-1) ?? 'project',
    projectId: brainId,
    directory: join(root, 'store', brainId),
    databasePath: join(root, 'store', brainId, 'project.db'),
    contentRoot,
    projectRoot: contentRoot,
    lockDir: brainLockDir(contentRoot),
    ...extra,
  } satisfies LocalBrainEntry;
}

interface Rig {
  readonly options: LocalBrainCreatorOptions;
  readonly opened: Parameters<LocalBrainCreatorOptions['supervisor']['openFolderForAgent']>[];
  readonly events: LocalBrainCreateEvent[];
  checked: CheckedBrain[];
  readonly entries: { push(...entries: LocalBrainEntry[]): void };
}

function recordedAt(brainId: string) {
  return (asked: string): FolderOwnerLookup => ({
    kind: 'local-brain',
    projectId: brainId,
    folder: asked,
    asked,
  });
}

function rig(
  overrides: {
    readonly owner?: (asked: string) => FolderOwnerLookup;
    readonly setUp?: FolderPreparationDeps['setUp'];
    readonly open?: (brainRoot: string) => AgentFolderOpen;
    readonly listedAfterOpen?: (brainRoot: string) => LocalBrainEntry | undefined;
    readonly opening?: Promise<void>;
  } = {},
): Rig {
  const state: Rig = {
    opened: [],
    events: [],
    checked: [],
    entries: {
      push: (...entries) => {
        state.checked.push(...entries.map((entry) => ({ entry })));
      },
    },
    options: {
      supervisor: {
        openFolderForAgent: async (target, startOptions) => {
          state.opened.push([target, startOptions]);
          await overrides.opening;
          const listed = (overrides.listedAfterOpen ?? ((at) => imported(BRAIN_ID, at)))(
            target.brainRoot,
          );
          if (listed !== undefined) state.entries.push(listed);
          return (
            overrides.open?.(target.brainRoot) ?? {
              kind: 'ready',
              outcome: 'started',
              projectId: BRAIN_ID,
            }
          );
        },
      },
      prepare: async (request) => ({
        kind: 'answered',
        value: await prepareBrainFolder(request, {
          lookupOwner: async (asked) =>
            overrides.owner?.(realpathSync(asked)) ?? { kind: 'untied', asked },
          ...(overrides.setUp === undefined ? {} : { setUp: overrides.setUp }),
        }),
      }),
      undo: async (folder, made) => ({ kind: 'answered', value: undoBrainFolder(folder, made) }),
      discover: async () => state.checked,
      event: (fields) => state.events.push(fields),
    },
  };
  return state;
}

function create(options: LocalBrainCreatorOptions, request: CreateLocalBrainRequest) {
  return createLocalBrainCreator(options).create(request);
}

describe('creating a new local brain', () => {
  test('a missing folder is made and imported as a brain with the name asked for', async () => {
    const r = rig();
    const folder = join(root, 'OpenKnowledge', 'Research');
    const answer = await create(r.options, { source: 'new', folder, name: 'Research notes' });
    expect(answer).toEqual({
      kind: 'created',
      brain: {
        id: BRAIN_ID,
        alias: 'Research',
        qualifiedName: 'this-device/Research',
        folder,
        name: 'Research',
      },
    });
    expect(existsSync(folder)).toBe(true);
    expect(r.opened).toEqual([
      [
        expect.objectContaining({ kind: 'folder', brainRoot: folder, alias: 'Research' }),
        { initialName: 'Research notes' },
      ],
    ]);
  });

  test('an empty folder, apart from Finder metadata, becomes a brain', async () => {
    const r = rig({ listedAfterOpen: (at) => imported(BRAIN_ID, at, { name: 'Lab' }) });
    const folder = join(root, 'lab');
    mkdirSync(folder);
    writeFileSync(join(folder, '.DS_Store'), '');
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({ kind: 'created', brain: { id: BRAIN_ID, name: 'Lab', folder } });
    expect(r.opened).toEqual([[expect.objectContaining({ brainRoot: folder }), undefined]]);
  });

  test('a folder with files is refused so a mistyped import path does not make an empty brain', async () => {
    const r = rig();
    const folder = join(root, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'hello.md'), '# Hello\n');
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'folder-not-empty' });
    expect(r.opened).toEqual([]);
    expect(hasExternalBrainState(folder)).toBe(false);
    expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  });

  test('a relative folder resolves against the caller cwd, and is refused without one', async () => {
    const r = rig();
    expect(await create(r.options, { source: 'new', folder: 'relative' })).toMatchObject({
      kind: 'refused',
      reason: 'folder-not-absolute',
    });
    expect(existsSync(join(root, 'relative'))).toBe(false);
    const answer = await create(r.options, { source: 'new', folder: 'relative', cwd: root });
    expect(answer).toMatchObject({ kind: 'created', brain: { folder: join(root, 'relative') } });
  });
});

describe('importing an existing folder', () => {
  test('a folder with files is imported', async () => {
    const r = rig();
    const folder = join(root, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'hello.md'), '# Hello\n');
    const answer = await create(r.options, { source: 'existing', folder });
    expect(answer).toMatchObject({ kind: 'created', brain: { id: BRAIN_ID, folder } });
  });

  test('a missing folder is refused and not made', async () => {
    const r = rig();
    const folder = join(root, 'gone');
    const answer = await create(r.options, { source: 'existing', folder });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'folder-missing' });
    expect(existsSync(folder)).toBe(false);
    expect(r.opened).toEqual([]);
  });

  test('a file is refused', async () => {
    const r = rig();
    const file = join(root, 'note.md');
    writeFileSync(file, '# Note\n');
    expect(await create(r.options, { source: 'existing', folder: file })).toMatchObject({
      kind: 'refused',
      reason: 'not-a-folder',
    });
  });
});

describe('a folder that already belongs to a brain', () => {
  test('a rerun answers with the brain already there instead of importing again', async () => {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'hello.md'), '# Hello\n');
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    r.entries.push(imported(BRAIN_ID, folder));
    for (const source of ['new', 'existing'] as const)
      expect(await create(r.options, { source, folder })).toMatchObject({
        kind: 'already-a-brain',
        brain: { id: BRAIN_ID, qualifiedName: 'this-device/notes', folder },
      });
    expect(r.opened).toEqual([]);
  });

  test('a folder inside another brain is refused naming that brain, and nothing is made', async () => {
    const parent = join(root, 'work');
    mkdirSync(parent);
    initContent(parent);
    const r = rig();
    r.entries.push(imported(OTHER_ID, parent));
    const folder = join(parent, 'deeper', 'inner');
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({
      kind: 'refused',
      reason: 'inside-brain',
      message: expect.stringContaining('this-device/work'),
    });
    expect(existsSync(join(parent, 'deeper'))).toBe(false);
    expect(r.opened).toEqual([]);
  });
});

describe('unsafe places', () => {
  test('the home folder is refused the way start refuses it', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    const r = rig();
    const answer = await create(r.options, { source: 'existing', folder: home });
    expect(answer).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
      message: expect.stringContaining('home directory'),
    });
    expect(r.opened).toEqual([]);
  });
});

describe('opening the brain', () => {
  test('a first import past the ready bound answers opening and names the brain once listed', async () => {
    const r = rig({ open: () => ({ kind: 'importing' }) });
    const folder = join(root, 'big');
    mkdirSync(folder);
    writeFileSync(join(folder, 'a.md'), '# A\n');
    expect(await create(r.options, { source: 'existing', folder })).toMatchObject({
      kind: 'opening',
      folder,
      brain: { id: BRAIN_ID, folder },
    });
  });

  test('an import not yet listed answers opening without a brain', async () => {
    const r = rig({ open: () => ({ kind: 'importing' }), listedAfterOpen: () => undefined });
    const folder = join(root, 'big');
    mkdirSync(folder);
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({ kind: 'opening', folder });
    expect(answer).not.toHaveProperty('brain');
  });

  test('a missing database reported by the start is refused as missing brain files', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'project-database-missing',
      message: 'missing',
      databasePath: '/state/brain/project.db',
    };
    const r = rig({ open: () => ({ kind: 'failed', failure }) });
    const folder = join(root, 'notes');
    mkdirSync(folder);
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      reason: 'brain-files-missing',
    });
  });

  test('another start failure is refused with its message', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'project-open-elsewhere',
      message: 'This brain is open in another OpenKnowledge.',
    };
    const r = rig({ open: () => ({ kind: 'failed', failure }) });
    const folder = join(root, 'notes');
    mkdirSync(folder);
    expect(await create(r.options, { source: 'new', folder })).toEqual({
      kind: 'refused',
      reason: 'open-failed',
      message: 'This brain is open in another OpenKnowledge.',
      failure: 'project-open-elsewhere',
    });
  });
});

describe('diagnostics', () => {
  test('each create logs one event with its source, result, reason and time, and no folder path', async () => {
    const r = rig();
    const ticks = [100, 142];
    const options = { ...r.options, now: () => ticks.shift() ?? 142 };
    await create(options, { source: 'existing', folder: join(root, 'gone') });
    expect(r.events).toEqual([
      {
        event: 'local-brain.create',
        via: 'agent',
        folderSource: 'existing',
        result: 'refused',
        reason: 'folder-missing',
        waitedMs: 42,
      },
    ]);
    expect(JSON.stringify(r.events)).not.toContain(root);
  });
});

describe('a folder starting with ~', () => {
  test('~/ resolves inside the home folder', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    const r = rig();
    const answer = await create(r.options, { source: 'new', folder: '~/Research' });
    expect(answer).toMatchObject({ kind: 'created', brain: { folder: join(home, 'Research') } });
    expect(existsSync(join(home, 'Research'))).toBe(true);
  });

  test('~ alone is the home folder and is refused as unsafe', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    vi.stubEnv('HOME', home);
    const r = rig();
    expect(await create(r.options, { source: 'existing', folder: '~' })).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
    });
    expect(r.opened).toEqual([]);
  });

  test('~user is refused as not absolute, even with a cwd', async () => {
    const r = rig();
    expect(
      await create(r.options, { source: 'new', folder: '~someone/notes', cwd: root }),
    ).toMatchObject({ kind: 'refused', reason: 'folder-not-absolute' });
    expect(existsSync(join(root, '~someone'))).toBe(false);
  });
});

describe('unsafe places are refused before anything is made or opened', () => {
  test('a missing folder in the Trash is refused and not made', async () => {
    const r = rig();
    const folder = join(root, '.Trash', 'notes');
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
      message: expect.stringContaining('Trash'),
    });
    expect(existsSync(join(root, '.Trash'))).toBe(false);
    expect(r.opened).toEqual([]);
  });

  test('a folder that is already set up as a brain is refused when it sits in the Trash', async () => {
    const folder = join(root, '.Trash', 'notes');
    mkdirSync(folder, { recursive: true });
    initContent(folder);
    const r = rig();
    expect(await create(r.options, { source: 'existing', folder })).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
      message: expect.stringContaining('Trash'),
    });
    expect(r.opened).toEqual([]);
  });

  test('a link to a brain folder outside its parent is refused as a symlink escape', async () => {
    const real = join(root, 'elsewhere', 'notes');
    mkdirSync(real, { recursive: true });
    initContent(real);
    mkdirSync(join(root, 'parent'));
    const link = join(root, 'parent', 'notes');
    symlinkSync(real, link);
    const r = rig();
    expect(await create(r.options, { source: 'existing', folder: link })).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
      message: expect.stringContaining('Symlink'),
    });
    expect(r.opened).toEqual([]);
  });
});

describe('a rerun while the brain is still importing', () => {
  function importingBrain(reason: 'import-incomplete' | 'not-yet-named') {
    const folder = join(root, 'big');
    mkdirSync(folder);
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    const entry: LocalBrainEntry = {
      kind: 'unavailable',
      reason,
      directory: join(root, 'store', BRAIN_ID),
      projectId: BRAIN_ID,
      contentRoot: folder,
      message: 'The folder has not finished importing.',
    };
    return { r, folder, entry };
  }

  test.each(['import-incomplete', 'not-yet-named'] as const)(
    'a brain listed as %s whose first import is running answers opening and opens nothing',
    async (reason) => {
      const { r, folder, entry } = importingBrain(reason);
      r.checked.push({ entry, firstImport: 'running' });
      const answer = await create(r.options, { source: 'existing', folder });
      expect(answer).toMatchObject({ kind: 'opening', folder });
      expect(answer).not.toHaveProperty('brain');
      expect(r.opened).toEqual([]);
    },
  );

  test.each([
    ['import-incomplete', 'not-running'],
    ['import-incomplete', 'unreadable'],
    ['not-yet-named', undefined],
  ] as const)(
    'a brain listed as %s whose first import stopped (%s) is opened again as the same brain',
    async (reason, firstImport) => {
      const { r, folder, entry } = importingBrain(reason);
      r.checked.push(firstImport === undefined ? { entry } : { entry, firstImport });
      const answer = await create(r.options, { source: 'new', folder });
      expect(answer).toMatchObject({ kind: 'created', brain: { id: BRAIN_ID, folder } });
      expect(r.opened).toEqual([
        [expect.objectContaining({ brainRoot: folder, brainId: BRAIN_ID }), undefined],
      ]);
    },
  );

  test('a brain listed as still opening whose first import is running answers opening and opens nothing', async () => {
    const folder = join(root, 'big');
    mkdirSync(folder);
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    r.checked.push({
      entry: { ...imported(BRAIN_ID, folder), opening: true },
      firstImport: 'running',
    });
    const answer = await create(r.options, { source: 'existing', folder });
    expect(answer).toMatchObject({ kind: 'opening', folder });
    expect(r.opened).toEqual([]);
  });
});

describe('a brain that is ready but not listed yet', () => {
  test('discovery is asked once more and the brain answers created when it appears', async () => {
    const r = rig({ listedAfterOpen: () => undefined });
    const discover = r.options.discover;
    let calls = 0;
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      discover: async () => {
        calls++;
        if (calls === 2) r.entries.push(imported(BRAIN_ID, join(root, 'late')));
        return discover();
      },
    };
    const answer = await create(options, { source: 'new', folder: join(root, 'late') });
    expect(answer).toMatchObject({ kind: 'created', brain: { id: BRAIN_ID } });
  });

  test('a brain still not listed answers opening without claiming an import is running', async () => {
    const r = rig({ listedAfterOpen: () => undefined });
    const answer = await create(r.options, { source: 'new', folder: join(root, 'late') });
    expect(answer).toMatchObject({ kind: 'opening', folder: join(root, 'late') });
    expect(answer).not.toHaveProperty('brain');
    expect(answer.kind === 'opening' && answer.message).not.toMatch(/import/i);
  });
});

describe('a name asked for a folder that is already a brain', () => {
  function rerun() {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    r.entries.push(imported(BRAIN_ID, folder, { name: 'Notes' }));
    return { r, folder };
  }

  test('a different name is not applied, and the answer says brains update changes it', async () => {
    const { r, folder } = rerun();
    const answer = await create(r.options, { source: 'existing', folder, name: 'Team notes' });
    expect(answer).toMatchObject({
      kind: 'already-a-brain',
      brain: { name: 'Notes' },
      message: expect.stringMatching(/not changed.*brains update/s),
    });
  });

  test('the same name, or none, answers without a message', async () => {
    const { r, folder } = rerun();
    for (const name of ['Notes', undefined])
      expect(
        await create(r.options, {
          source: 'existing',
          folder,
          ...(name === undefined ? {} : { name }),
        }),
      ).not.toHaveProperty('message');
  });
});

describe('creates for one folder at the same time', () => {
  test('run one after another, so the folder is opened once and the second answers its brain', async () => {
    const { promise: opening, resolve: release } = Promise.withResolvers<void>();
    const folder = join(root, 'shared');
    const r = rig({
      opening,
      owner: (asked) =>
        r.opened.length > 0 ? recordedAt(BRAIN_ID)(asked) : { kind: 'untied', asked },
    });
    const creator = createLocalBrainCreator(r.options);
    const first = creator.create({ source: 'new', folder });
    const second = creator.create({ source: 'new', folder: `${folder}/` });
    await vi.waitFor(() => expect(r.opened).toHaveLength(1));
    release();
    expect(await first).toMatchObject({ kind: 'created', brain: { id: BRAIN_ID } });
    expect(await second).toMatchObject({ kind: 'already-a-brain', brain: { id: BRAIN_ID } });
    expect(r.opened).toHaveLength(1);
  });
});

describe('undoing what a create made', () => {
  test('a set-up that throws after the folder was made removes the folder and refuses', async () => {
    const r = rig({
      setUp: async (folder) => {
        initContent(folder);
        throw new Error('disk full');
      },
    });
    const folder = join(root, 'made', 'notes');
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({
      kind: 'refused',
      reason: 'folder-not-created',
      message: expect.stringContaining('disk full'),
    });
    expect(existsSync(join(root, 'made'))).toBe(false);
    expect(r.opened).toEqual([]);
  });

  test('a set-up that throws in a folder that was there removes only the set-up it made', async () => {
    const r = rig({
      setUp: async (folder) => {
        initContent(folder);
        throw new Error('disk full');
      },
    });
    const folder = join(root, 'notes');
    mkdirSync(folder);
    writeFileSync(join(folder, 'hello.md'), '# Hello\n');
    await create(r.options, { source: 'existing', folder });
    expect(existsSync(join(folder, 'hello.md'))).toBe(true);
    expect(hasExternalBrainState(folder)).toBe(false);
    expect(existsSync(join(folder, '.openknowledge'))).toBe(false);
  });

  test('an open that cannot succeed removes the folder this create made, with its set-up', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'project-open-refused',
      message: 'The brain could not be opened.',
    };
    const r = rig({ open: () => ({ kind: 'failed', failure }) });
    const folder = join(root, 'made', 'notes');
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      reason: 'open-failed',
      failure: 'project-open-refused',
    });
    expect(existsSync(join(root, 'made'))).toBe(false);
    expect(r.events).toEqual([
      expect.objectContaining({ failure: { kind: 'project-open-refused' }, rollback: 'undone' }),
    ]);
  });

  test('a set-up that throws after leaving a file it cannot remove says so', async () => {
    const r = rig({
      setUp: async (folder) => {
        writeFileSync(join(folder, 'stray.md'), '');
        throw new Error('disk full');
      },
    });
    const folder = join(root, 'made', 'notes');
    const answer = await create(r.options, { source: 'new', folder });
    expect(answer).toMatchObject({
      kind: 'refused',
      reason: 'folder-not-created',
      message: expect.stringContaining('could not be removed'),
    });
    expect(r.events).toEqual([expect.objectContaining({ rollback: 'not-undone' })]);
  });

  test('an open that cannot succeed and whose undo fails says what was left', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'project-open-refused',
      message: 'The brain could not be opened.',
    };
    const r = rig({ open: () => ({ kind: 'failed', failure }) });
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      undo: async () => ({ kind: 'unanswered' }),
    };
    const answer = await create(options, { source: 'new', folder: join(root, 'notes') });
    expect(answer).toMatchObject({
      kind: 'refused',
      reason: 'open-failed',
      message: expect.stringContaining('did not finish, so some of it may remain'),
    });
    expect(r.events).toEqual([expect.objectContaining({ rollback: 'unfinished' })]);
  });

  test('an open that throws removes the folder this create made before the error reaches the caller', async () => {
    const r = rig();
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      supervisor: {
        openFolderForAgent: async () => {
          throw new Error('supervisor gone');
        },
      },
    };
    const folder = join(root, 'made', 'notes');
    await expect(create(options, { source: 'new', folder })).rejects.toThrow('supervisor gone');
    expect(existsSync(join(root, 'made'))).toBe(false);
    expect(r.events).toEqual([expect.objectContaining({ result: 'threw', rollback: 'undone' })]);
  });

  test('an open that may still finish keeps the folder, and a rerun opens it', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'canceled',
      message: 'The start was canceled.',
    };
    let fail = true;
    const r = rig({
      open: () =>
        fail
          ? { kind: 'failed', failure }
          : { kind: 'ready', outcome: 'started', projectId: BRAIN_ID },
    });
    const folder = join(root, 'notes');
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      failure: 'canceled',
    });
    expect(existsSync(folder)).toBe(true);
    expect(hasExternalBrainState(folder)).toBe(true);
    fail = false;
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({ kind: 'created' });
  });
});

describe('who owns the folder', () => {
  test('a folder synced to a Cloud brain is refused naming that brain, and nothing is made', async () => {
    const synced = join(root, 'synced');
    mkdirSync(synced);
    const r = rig({
      owner: (asked) => ({
        kind: 'cloud-folder',
        projectUrl: 'https://openknowledge.example/acme/handbook',
        folder: synced,
        asked,
      }),
    });
    const folder = join(synced, 'drafts');
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      reason: 'inside-brain',
      message: expect.stringContaining('https://openknowledge.example/acme/handbook'),
    });
    expect(existsSync(folder)).toBe(false);
    expect(r.opened).toEqual([]);
  });

  test('an owner that cannot be read answers folder-unreadable with its cause and makes nothing', async () => {
    const r = rig({ owner: () => ({ kind: 'unreadable', detail: 'registry busy' }) });
    const folder = join(root, 'notes');
    expect(await create(r.options, { source: 'new', folder })).toMatchObject({
      kind: 'refused',
      reason: 'folder-unreadable',
      message: expect.stringContaining('registry busy'),
    });
    expect(existsSync(folder)).toBe(false);
  });

  test('a folder of keys under the home folder is refused as unsafe', async () => {
    const home = join(root, 'home');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    vi.stubEnv('HOME', home);
    const r = rig();
    expect(await create(r.options, { source: 'existing', folder: '~/.ssh' })).toMatchObject({
      kind: 'refused',
      reason: 'unsafe-location',
      message: expect.stringContaining('settings or keys'),
    });
    expect(existsSync(join(home, '.ssh', '.openknowledge'))).toBe(false);
    expect(r.opened).toEqual([]);
  });
});

describe('a folder check that does not answer', () => {
  test('a helper that ends without answering is refused as folder-check-unavailable', async () => {
    const r = rig();
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      prepare: async () => ({ kind: 'unanswered' }),
    };
    const answer = await create(options, { source: 'new', folder: join(root, 'notes') });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'folder-check-unavailable' });
    expect(answer.kind === 'refused' && answer.message).not.toMatch(/no brain was made/);
    expect(r.events).toEqual([expect.objectContaining({ check: 'unanswered' })]);
  });

  test.each([
    [
      'past its bound in a protected Mac folder asks the agent to check with the user first',
      'darwin',
      'aborted',
      true,
    ],
    ['past its bound elsewhere keeps the plain retry advice', 'linux', 'aborted', false],
    [
      'that got no answer in a protected Mac folder keeps the plain retry advice',
      'darwin',
      'unanswered',
      false,
    ],
  ] as const)('a check %s', async (_, platform, outcome, protectedFolder) => {
    const r = rig();
    const folder = join(root, 'Downloads', 'notes');
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      protectedFolderSystem: { platform, userHome: root },
      prepare: async () => ({ kind: outcome }),
    };
    const answer = await create(options, { source: 'existing', folder });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'folder-check-unavailable' });
    const message = answer.kind === 'refused' ? answer.message : '';
    if (protectedFolder) {
      expect(message).toContain(
        'macOS may be asking for or blocking permission to use your Downloads folder.',
      );
      expect(message).toContain(
        'Check with the user before retrying: ask them to answer any macOS request from OpenKnowledge to access this folder.',
      );
      expect(message).not.toContain('retry shortly');
    } else {
      expect(message).toContain('retry shortly to finish it.');
      expect(message).not.toContain('macOS');
    }
  });

  test('a check past its bound is abandoned and does not hold the folder for the next create', async () => {
    const r = rig();
    const bound = Promise.withResolvers<void>();
    let asks = 0;
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      checkBound: () => bound.promise,
      prepare: async (request, signal) => {
        asks++;
        if (asks > 1) return r.options.prepare(request, signal);
        await new Promise<void>((done) => signal.addEventListener('abort', () => done()));
        return { kind: 'aborted' };
      },
    };
    const creator = createLocalBrainCreator(options);
    const folder = join(root, 'notes');
    const first = creator.create({ source: 'new', folder });
    const second = creator.create({ source: 'new', folder });
    await vi.waitFor(() => expect(asks).toBe(1));
    bound.resolve();
    expect(await first).toMatchObject({ kind: 'refused', reason: 'folder-check-unavailable' });
    expect(await second).toMatchObject({ kind: 'created' });
    expect(r.events).toContainEqual(expect.objectContaining({ check: 'aborted' }));
  });
});

describe('a listing that fails', () => {
  test('before anything changed, a rerun on a brain answers folder-check-unavailable', async () => {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      discover: async () => {
        throw new Error('listing unread');
      },
    };
    expect(await create(options, { source: 'existing', folder })).toMatchObject({
      kind: 'refused',
      reason: 'folder-check-unavailable',
    });
    expect(r.opened).toEqual([]);
    expect(r.events).toEqual([expect.objectContaining({ listingFailed: true })]);
  });

  test('after the brain opened, the answer is opening and one event is logged', async () => {
    const r = rig();
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      discover: async () => {
        throw new Error('listing unread');
      },
    };
    const folder = join(root, 'notes');
    expect(await create(options, { source: 'new', folder })).toMatchObject({
      kind: 'opening',
      folder,
    });
    expect(r.events).toEqual([expect.objectContaining({ result: 'opening', listingFailed: true })]);
  });

  test('a create that throws still logs exactly one event', async () => {
    const r = rig();
    const options: LocalBrainCreatorOptions = {
      ...r.options,
      supervisor: {
        openFolderForAgent: async () => {
          throw new Error('supervisor gone');
        },
      },
    };
    await expect(create(options, { source: 'new', folder: join(root, 'notes') })).rejects.toThrow(
      'supervisor gone',
    );
    expect(r.events).toEqual([expect.objectContaining({ result: 'threw', folderSource: 'new' })]);
  });
});

describe('refusal messages', () => {
  test('a brain whose stored files are missing at start is refused without naming internal paths', async () => {
    const failure: BrainServerStartFailure = {
      kind: 'project-database-missing',
      message: 'missing',
      databasePath: '/state/brain/project.db',
    };
    const r = rig({ open: () => ({ kind: 'failed', failure }) });
    const answer = await create(r.options, { source: 'new', folder: join(root, 'notes') });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'brain-files-missing' });
    expect(JSON.stringify(answer)).not.toContain('/state/brain');
  });

  test('a recorded brain missing from the listing is refused without its raw id', async () => {
    const folder = join(root, 'notes');
    mkdirSync(folder);
    const r = rig({ owner: recordedAt(BRAIN_ID) });
    const answer = await create(r.options, { source: 'existing', folder });
    expect(answer).toMatchObject({ kind: 'refused', reason: 'brain-unavailable' });
    expect(JSON.stringify(answer)).not.toContain(BRAIN_ID);
  });
});

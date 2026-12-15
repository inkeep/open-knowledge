import { randomUUID } from 'node:crypto';
import { appendFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createLinkReplace,
  createNativeExchange,
  daemonFsAdapter,
  type PublicationExchange,
  type PublicationFsAdapter,
  type PublicationLinkReplace,
} from '@inkeep/openknowledge-daemon';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  createBrainStorageProviders as createProjectStorageProviders,
  type BrainStorageBundle as ProjectStorageBundle,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { describe, expect, onTestFinished, test } from 'vitest';
import { LocalBrainImport } from './import.ts';
import { LocalProjector } from './projector.ts';

const base = 'Accounted version A.\n';
const earlier = 'Earlier canonical version B.\n';
const outside = 'Saved by another program.\n';
const swapping = process.platform !== 'win32';
const onMacOS = () => createNativeExchange({ platform: 'darwin' });

function stagingThrough(adapter: PublicationFsAdapter): PublicationFsAdapter {
  const publish = adapter.publish;
  if (publish === undefined) return adapter;
  return {
    ...adapter,
    publish: async (from, to) => {
      if (from.includes('.publication-draft.tmp.')) publishFile(from, to, false);
      else await publish(from, to);
    },
  };
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-projector-exchange-')));
  const resources: {
    db?: NodeProjectDb;
    importer?: LocalBrainImport;
    storage?: ProjectStorageBundle;
    lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.storage?.collaborationPersistence.drain?.(5000);
    } finally {
      try {
        await resources.lease?.release();
      } finally {
        resources.importer?.close();
        resources.db?.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  await mkdir(folder);
  await mkdir(state);
  const target = join(folder, 'note.md');
  await writeFile(target, base, { flag: 'wx', flush: true });
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  resources.importer = importer;
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  resources.storage = storage;
  resources.lease = await storage.lease.acquire();
  const row = (
    await db.query<{ doc_id: string; current_epoch: string; update_bytes: Uint8Array }>(
      `SELECT d.doc_id, d.current_epoch, r.update_bytes
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id WHERE r.workspace_id = ? AND d.name = ?`,
      [`${bindingId}:${generation}:1`, 'note.md'],
    )
  ).rows[0];
  if (!row) throw new Error('Missing imported document');
  const edit = async (content: string) => {
    row.update_bytes = stageFileContent(row.update_bytes, content);
    await storage.transactCanonical((tx) =>
      appendLogUpdate(tx, {
        docId: parseDocId(row.doc_id),
        epoch: row.current_epoch,
        bytes: row.update_bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    expect(await LocalProjectionJournal.pending(db, bindingId)).not.toHaveLength(0);
  };
  const projector = (
    options: {
      readonly fsAdapter?: PublicationFsAdapter;
      readonly gitFence?: { unchanged(): boolean };
    } = {},
  ) =>
    new LocalProjector({
      ...(options.fsAdapter === undefined ? {} : { fsAdapter: stagingThrough(options.fsAdapter) }),
      ...(options.gitFence === undefined ? {} : { gitFence: options.gitFence }),
      db,
      folder,
      bindingId,
      transactCanonical: storage.transactCanonical,
    });
  return {
    db,
    folder,
    target,
    edit,
    projector,
    disk: () => readFile(target, 'utf8'),
    leftovers: () => readdirSync(folder).filter((name) => name.includes('.publication-')),
  };
}

type Step = readonly [operation: string, from: string, to: string];

function kindOf(path: string): string {
  const name = basename(path);
  if (name.includes('.publication-stage.')) return 'stage';
  if (name.includes('.publication-capture.')) return 'capture';
  if (name.includes('.publication-draft.')) return 'draft';
  return name;
}

function watching(
  adapter: PublicationFsAdapter,
  target: string,
  steps: Step[],
  contents: (string | null)[],
): PublicationFsAdapter {
  const observe = () => {
    const present = lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    contents.push(present ? readFileSync(target, 'utf8') : null);
  };
  const exchange = adapter.exchange;
  const linkReplace = adapter.linkReplace;
  return {
    ...adapter,
    rename: async (from, to) => {
      observe();
      steps.push(['rename', kindOf(from), kindOf(to)]);
      await adapter.rename(from, to);
      observe();
    },
    publish: async (from, to) => {
      observe();
      steps.push(['publish', kindOf(from), kindOf(to)]);
      await adapter.publish?.(from, to);
      observe();
    },
    ...(exchange === undefined
      ? {}
      : {
          exchange: {
            supports: (path, purpose) => exchange.supports(path, purpose),
            swap: async (from, to, purpose) => {
              observe();
              steps.push([`swap:${purpose}`, kindOf(from), kindOf(to)]);
              const swapped = await exchange.swap(from, to, purpose);
              observe();
              return swapped;
            },
          },
        }),
    ...(linkReplace === undefined
      ? {}
      : {
          linkReplace: {
            supports: (path, purpose) => linkReplace.supports(path, purpose),
            link: async (from, to, displaced) => {
              observe();
              steps.push(['link', kindOf(from), kindOf(to)]);
              const linked = await linkReplace.link(from, to, displaced);
              observe();
              return linked;
            },
            replace: async (from, to, displaced, beforeRename) => {
              observe();
              steps.push(['replace', kindOf(from), kindOf(to)]);
              const replaced = await linkReplace.replace(from, to, displaced, beforeRename);
              observe();
              return replaced;
            },
          },
        }),
  };
}

describe.runIf(swapping)('LocalProjector replaces a page through the exchange', () => {
  test('an exchange-capable adapter swaps the page into place', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const steps: Step[] = [];
    const contents: (string | null)[] = [];
    const adapter = watching(
      { ...daemonFsAdapter, exchange: onMacOS() },
      f.target,
      steps,
      contents,
    );
    expect(await f.projector({ fsAdapter: adapter }).drain()).toEqual({
      settled: 1,
      conflicts: [],
    });
    expect(await f.disk()).toBe(earlier);
    expect(steps).toEqual([
      ['rename', 'stage', 'capture'],
      ['swap:publish', 'capture', 'note.md'],
    ]);
    expect(contents).not.toContain(null);
    expect(f.leftovers()).toEqual([]);
  });

  test('a save after the pre-read and before the swap is a conflict that never shows the new page', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const steps: Step[] = [];
    const contents: (string | null)[] = [];
    const native = onMacOS();
    const exchange: PublicationExchange = {
      supports: async (path, purpose) => {
        appendFileSync(path, outside);
        return native.supports(path, purpose);
      },
      swap: (from, to, purpose) => native.swap(from, to, purpose),
    };
    const pass = await f
      .projector({
        fsAdapter: watching({ ...daemonFsAdapter, exchange }, f.target, steps, contents),
      })
      .drain();
    expect(pass.settled).toBe(0);
    expect(pass.conflicts).toHaveLength(1);
    expect(await f.disk()).toBe(base + outside);
    expect(contents).not.toContain(earlier);
    expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  test('a save during the swap is swapped back and kept as a conflict', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const native = onMacOS();
    const exchange: PublicationExchange = {
      supports: (path, purpose) => native.supports(path, purpose),
      swap: async (from, to, purpose) => {
        if (purpose === 'publish') appendFileSync(to, outside);
        return native.swap(from, to, purpose);
      },
    };
    const pass = await f.projector({ fsAdapter: { ...daemonFsAdapter, exchange } }).drain();
    expect(pass.settled).toBe(0);
    expect(pass.conflicts).toHaveLength(1);
    expect(await f.disk()).toBe(base + outside);
    expect(f.leftovers().filter((name) => name.includes('.publication-capture.'))).toEqual([]);
    expect(
      f
        .leftovers()
        .filter((name) => name.includes('.publication-stage.'))
        .map((name) => readFileSync(join(f.folder, name), 'utf8')),
    ).toEqual([earlier]);
  });

  test('a Git transition during the swap back still puts the saved page back', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const native = onMacOS();
    let transition = false;
    const exchange: PublicationExchange = {
      supports: (path, purpose) => native.supports(path, purpose),
      swap: async (from, to, purpose) => {
        if (purpose === 'publish') appendFileSync(to, outside);
        const swapped = await native.swap(from, to, purpose);
        if (purpose === 'publish') transition = true;
        return swapped;
      },
    };
    const pass = await f
      .projector({
        fsAdapter: { ...daemonFsAdapter, exchange },
        gitFence: { unchanged: () => !transition },
      })
      .drain()
      .catch((error: unknown) => error);
    expect(pass).toEqual({ settled: 0, conflicts: [], fenced: true });
    expect(await f.disk()).toBe(base + outside);
    expect(f.leftovers().filter((name) => name.includes('.publication-capture.'))).toEqual([]);
    expect(
      f
        .leftovers()
        .filter((name) => name.includes('.publication-stage.'))
        .map((name) => readFileSync(join(f.folder, name), 'utf8')),
    ).toEqual([earlier]);
  });
});

describe('LocalProjector replaces a page through a hard link and one rename', () => {
  const linking = (
    linkReplace: PublicationLinkReplace = createLinkReplace(),
  ): PublicationFsAdapter => ({ ...daemonFsAdapter, linkReplace });

  const captures = (f: Awaited<ReturnType<typeof fixture>>) =>
    f
      .leftovers()
      .filter((name) => name.includes('.publication-capture.'))
      .map((name) => readFileSync(join(f.folder, name), 'utf8'));

  const stages = (f: Awaited<ReturnType<typeof fixture>>) =>
    f
      .leftovers()
      .filter((name) => name.includes('.publication-stage.'))
      .map((name) => readFileSync(join(f.folder, name), 'utf8'));

  test('a link-capable adapter links the page aside and renames the candidate over it', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const steps: Step[] = [];
    const contents: (string | null)[] = [];
    const adapter = watching(linking(), f.target, steps, contents);
    expect(await f.projector({ fsAdapter: adapter }).drain()).toEqual({
      settled: 1,
      conflicts: [],
    });
    expect(await f.disk()).toBe(earlier);
    expect(steps).toEqual([
      ['link', 'note.md', 'capture'],
      ['replace', 'stage', 'note.md'],
    ]);
    expect(contents).not.toContain(null);
    expect(lstatSync(f.target).nlink).toBe(1);
    expect(f.leftovers()).toEqual([]);
  });

  test('a save after the pre-read and before the link is a conflict that never shows the new page', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const steps: Step[] = [];
    const contents: (string | null)[] = [];
    const native = createLinkReplace();
    const linkReplace: PublicationLinkReplace = {
      supports: async (path, purpose) => {
        appendFileSync(path, outside);
        return native.supports(path, purpose);
      },
      link: (target, capture, displaced) => native.link(target, capture, displaced),
      replace: (stage, target, displaced, beforeRename) =>
        native.replace(stage, target, displaced, beforeRename),
    };
    const pass = await f
      .projector({ fsAdapter: watching(linking(linkReplace), f.target, steps, contents) })
      .drain();
    expect(pass.settled).toBe(0);
    expect(pass.conflicts).toHaveLength(1);
    expect(await f.disk()).toBe(base + outside);
    expect(contents).not.toContain(earlier);
    expect(steps.filter(([operation]) => operation === 'link')).toEqual([]);
    expect(f.leftovers()).toEqual([]);
  });

  const recovered = async (f: Awaited<ReturnType<typeof fixture>>) =>
    (
      await f.db.query<{ bytes: Uint8Array }>(
        'SELECT bytes FROM recovery_version WHERE rel_path = ?',
        ['note.md'],
      )
    ).rows.map((row) => Buffer.from(row.bytes).toString('utf8'));

  const savingBeforeReplacements = (saves: string[]): PublicationLinkReplace => {
    const native = createLinkReplace();
    return {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: async (from, target, displaced, beforeRename) => {
        const save = saves.shift();
        if (save !== undefined) appendFileSync(target, save);
        return native.replace(from, target, displaced, beforeRename);
      },
    };
  };

  test('a save in place between the link and the rename is put back on the page and kept as a conflict', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const contents: (string | null)[] = [];
    const pass = await f
      .projector({
        fsAdapter: watching(linking(savingBeforeReplacements([outside])), f.target, [], contents),
      })
      .drain();
    expect(pass.settled).toBe(0);
    expect(pass.conflicts).toHaveLength(1);
    expect(await f.disk()).toBe(base + outside);
    expect(contents).not.toContain(null);
    expect(lstatSync(f.target).nlink).toBe(1);
    expect(captures(f)).toEqual([]);
    expect(stages(f)).toEqual([earlier]);
    expect(await recovered(f)).toContain(base + outside);
  });

  test('a save in place on the new page while an earlier save is put back is kept beside it', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const later = 'Saved again by another program.\n';
    const saves = [outside, later];
    const pass = await f.projector({ fsAdapter: linking(savingBeforeReplacements(saves)) }).drain();
    expect(saves).toEqual([]);
    expect(pass.settled).toBe(0);
    expect(pass.conflicts).toHaveLength(1);
    expect(await f.disk()).toBe(base + outside);
    expect(captures(f)).toEqual([earlier + later]);
    expect(stages(f)).toEqual([]);
    expect(await recovered(f)).toEqual(expect.arrayContaining([base + outside, earlier + later]));
  });

  test('a Git transition while a save is put back still puts the saved page back', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const native = createLinkReplace();
    let replacements = 0;
    const linkReplace: PublicationLinkReplace = {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (target, aside, displaced) => native.link(target, aside, displaced),
      replace: async (from, target, displaced, beforeRename) => {
        replacements++;
        if (replacements === 1) appendFileSync(target, outside);
        return native.replace(from, target, displaced, beforeRename);
      },
    };
    const pass = await f
      .projector({
        fsAdapter: linking(linkReplace),
        gitFence: { unchanged: () => replacements < 2 },
      })
      .drain()
      .catch((error: unknown) => error);
    expect(replacements).toBe(2);
    expect(pass).toEqual({ settled: 0, conflicts: [], fenced: true });
    expect(await f.disk()).toBe(base + outside);
    expect(captures(f)).toEqual([]);
    expect(stages(f)).toEqual([earlier]);
  });

  test('a Git transition between the link and the rename leaves the page in place with no second name', async () => {
    const f = await fixture();
    await f.edit(earlier);
    const native = createLinkReplace();
    let transition = false;
    const linkReplace: PublicationLinkReplace = {
      supports: (path, purpose) => native.supports(path, purpose),
      link: async (target, capture, displaced) => {
        const linked = await native.link(target, capture, displaced);
        transition = true;
        return linked;
      },
      replace: (stage, target, displaced, beforeRename) =>
        native.replace(stage, target, displaced, beforeRename),
    };
    const original = lstatSync(f.target, { bigint: true }).ino;
    const pass = await f
      .projector({
        fsAdapter: linking(linkReplace),
        gitFence: { unchanged: () => !transition },
      })
      .drain()
      .catch((error: unknown) => error);
    expect(pass).toEqual({ settled: 0, conflicts: [], fenced: true });
    expect(await f.disk()).toBe(base);
    expect(lstatSync(f.target, { bigint: true }).ino).toBe(original);
    expect(lstatSync(f.target).nlink).toBe(1);
    expect(captures(f)).toEqual([]);
    expect(stages(f)).toEqual([earlier]);
  });
});

test('the default adapter keeps the page on disk whenever the git fence looks', async () => {
  const f = await fixture();
  await f.edit(earlier);
  const seen: boolean[] = [];
  const projector = f.projector({
    gitFence: {
      unchanged: () => {
        seen.push(lstatSync(f.target, { throwIfNoEntry: false }) !== undefined);
        return true;
      },
    },
  });
  expect(await projector.drain()).toEqual({ settled: 1, conflicts: [] });
  expect(await f.disk()).toBe(earlier);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen).not.toContain(false);
});

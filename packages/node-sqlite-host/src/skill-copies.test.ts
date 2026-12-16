import { readdirSync, writeFileSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import {
  recordedSkillCopies,
  recordSkillPlacement,
} from '@inkeep/openknowledge-server/skill-placements';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test, vi } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { createFolderSkillCopies } from './skill-copies.ts';

const NAME = 'kept-in-sync';
const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Folder {
  readonly root: string;
  readonly folder: string;
  readonly ledgerPath: string;
}

async function folder(): Promise<Folder> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-copies-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folderPath = join(root, 'notes');
  await mkdir(join(folderPath, '.openknowledge'), { recursive: true });
  await writeFile(join(folderPath, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folderPath, 'welcome.md'), '# Welcome\n');
  return {
    root,
    folder: folderPath,
    ledgerPath: join(brainLockDir(folderPath), 'skill-placements.json'),
  };
}

async function boot(
  box: Folder,
  homes: { skillsHome?: boolean } = { skillsHome: true },
): Promise<LocalFolderHost> {
  const home = join(box.root, 'home');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: box.folder,
    stateRoot: join(box.root, 'state'),
    authorityRegistryPath: join(box.root, 'authority', 'registry.sqlite'),
    ...(homes.skillsHome ? { skillsHome: home } : {}),
    configHomeDir: home,
    agentThreads: { globalDir: join(home, '.openknowledge') },
  });
  closers.push(() => host.close());
  return host;
}

async function ledger(box: Folder) {
  return JSON.parse(await readFile(box.ledgerPath, 'utf8')) as {
    skills: Record<string, { path: string; mode: string; hash?: string }[]>;
    preferences?: Record<string, string>;
    sources?: Record<string, string>;
  };
}

function databaseRows(box: Folder, sql: string): unknown[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.sqlite') && entry.name !== 'registry.sqlite') found.push(path);
    }
  };
  walk(join(box.root, 'state'));
  expect(found).toHaveLength(1);
  const database = new DatabaseSync(found[0] ?? '', { readOnly: true });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
}

const skillText = (body: string) => `---\nname: ${NAME}\ndescription: Kept in sync.\n---\n${body}`;

async function writeSkillAt(base: string, dir: string, body: string): Promise<string> {
  await mkdir(join(base, dir), { recursive: true });
  await writeFile(join(base, dir, 'SKILL.md'), skillText(body));
  return parseSkillDir(join(base, dir))?.contentHash ?? '';
}

test('a host given only a config home refreshes the global skills under that home', async () => {
  const box = await folder();
  const home = join(box.root, 'home');
  await writeSkillAt(home, '.agents/skills/kept-in-sync', '# New\n');
  const stale = await writeSkillAt(home, '.codex/skills/kept-in-sync', '# Old\n');
  await recordSkillPlacement(home, NAME, {
    path: '.codex/skills/kept-in-sync',
    mode: 'copy',
    hash: stale,
  });

  const host = await boot(box, {});
  await host.opening;
  await host.runtime.skillCopySync?.settled();

  expect(await readFile(join(home, '.codex/skills/kept-in-sync/SKILL.md'), 'utf8')).toContain(
    '# New',
  );
});

test('a boot over recorded copies refreshes an untouched stale copy into a link once and keeps a fork and the other records', async () => {
  const box = await folder();
  await writeSkillAt(box.folder, '.agents/skills/kept-in-sync', '# New\n');
  const stale = await writeSkillAt(box.folder, '.codex/skills/kept-in-sync', '# Old\n');
  await writeSkillAt(box.folder, '.opencode/skills/kept-in-sync', '# Fork\n');
  await mkdir(dirname(box.ledgerPath), { recursive: true });
  await writeFile(
    box.ledgerPath,
    `${JSON.stringify({
      schema: 1,
      skills: {
        [NAME]: [
          { path: '.codex/skills/kept-in-sync', mode: 'copy', hash: stale },
          { path: '.opencode/skills/kept-in-sync', mode: 'copy', hash: stale },
          { path: '.team/skills/kept-in-sync', mode: 'link' },
        ],
      },
      preferences: { [NAME]: 'copy' },
      sources: { [NAME]: 'agents' },
    })}\n`,
  );

  let host = await boot(box);
  expect(await host.settleProjection(10_000)).toBe(true);
  await host.runtime.skillCopySync?.settled();
  expect(await host.settleProjection(10_000)).toBe(true);
  host.localBrain.eraser.wake();
  await host.localBrain.eraser.idle();

  const codex = join(box.folder, '.codex/skills', NAME);
  expect((await lstat(codex)).isSymbolicLink()).toBe(true);
  expect(await readlink(codex)).toBe(`../../.agents/skills/${NAME}`);
  expect(await readFile(join(codex, 'SKILL.md'), 'utf8')).toContain('# New');
  const opencode = join(box.folder, '.opencode/skills', NAME);
  expect((await lstat(opencode)).isDirectory()).toBe(true);
  expect(await readFile(join(opencode, 'SKILL.md'), 'utf8')).toContain('# Fork');
  const after = await ledger(box);
  expect(after.skills).toEqual({
    [NAME]: [{ path: '.team/skills/kept-in-sync', mode: 'link' }],
  });
  expect(after.preferences).toEqual({ [NAME]: 'copy' });
  expect(after.sources).toEqual({ [NAME]: 'agents' });
  expect(databaseRows(box, 'SELECT count(*) AS n FROM skill_copy_conversions')).toEqual([{ n: 1 }]);
  expect(databaseRows(box, 'SELECT * FROM skill_copy_placements')).toEqual([]);
  const conversionRows = () =>
    databaseRows(
      box,
      "SELECT principal_id, session FROM doc_updates WHERE session = 'skill-copy-sync' UNION ALL SELECT principal_id, session FROM catalog_events WHERE session = 'skill-copy-sync'",
    );
  const converted = conversionRows();
  expect(converted.length).toBeGreaterThan(0);

  await host.close();
  await recordSkillPlacement(box.folder, NAME, {
    path: '.opencode/skills/kept-in-sync',
    mode: 'copy',
    hash: stale,
  });
  host = await boot(box);
  expect(await host.settleProjection(10_000)).toBe(true);
  await host.runtime.skillCopySync?.settled();
  expect(await host.settleProjection(10_000)).toBe(true);
  host.localBrain.eraser.wake();
  await host.localBrain.eraser.idle();

  expect((await lstat(opencode)).isDirectory()).toBe(true);
  expect((await ledger(box)).skills[NAME]?.map((entry) => entry.path).sort()).toEqual([
    '.opencode/skills/kept-in-sync',
    '.team/skills/kept-in-sync',
  ]);
  expect(conversionRows()).toEqual(converted);
});

test('a recorded copy whose refresh is refused stays recorded and becomes a link once its skill no longer links outside the folder', async () => {
  const box = await folder();
  await writeSkillAt(box.folder, '.agents/skills/kept-in-sync', '# New\n');
  await writeFile(join(box.root, 'outside.md'), 'outside\n');
  const outsideLink = join(box.folder, '.agents/skills', NAME, 'outside.md');
  await symlink(join(box.root, 'outside.md'), outsideLink);
  const stale = await writeSkillAt(box.folder, '.codex/skills/kept-in-sync', '# Old\n');
  await recordSkillPlacement(box.folder, NAME, {
    path: '.codex/skills/kept-in-sync',
    mode: 'copy',
    hash: stale,
  });
  const settle = async (host: LocalFolderHost) => {
    expect(await host.settleProjection(10_000)).toBe(true);
    await host.runtime.skillCopySync?.settled();
    expect(await host.settleProjection(10_000)).toBe(true);
  };

  let host = await boot(box);
  await settle(host);

  const codex = join(box.folder, '.codex/skills', NAME);
  expect((await lstat(codex)).isDirectory()).toBe(true);
  expect(await readFile(join(codex, 'SKILL.md'), 'utf8')).toContain('# Old');
  expect((await ledger(box)).skills[NAME]).toEqual([
    { path: '.codex/skills/kept-in-sync', mode: 'copy', hash: stale },
  ]);

  await host.close();
  await rm(outsideLink);
  host = await boot(box);
  await settle(host);

  expect((await lstat(codex)).isSymbolicLink()).toBe(true);
  expect(await readlink(codex)).toBe(`../../.agents/skills/${NAME}`);
  expect(await readFile(join(codex, 'SKILL.md'), 'utf8')).toContain('# New');
});

const notConverted = {
  converted: async () => false,
  convert: async () => false,
  markConverted: async () => {},
};

async function resyncRig(settle: () => Promise<boolean>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-resync-')));
  roots.push(root);
  let projection = async () => true;
  const settleProjection = vi.fn(() => projection());
  const copies = createFolderSkillCopies({ brainDir: root, contentDir: root, settleProjection });
  closers.push(() => copies.close());
  let edit: (id: DocId) => void = () => {};
  copies.startResync({
    skillsHome: join(root, 'home'),
    pathForId: () => '.agents/skills/kept-in-sync/SKILL.md',
    onAppended: (listener) => {
      edit = listener;
      return () => {};
    },
    onCatalogChange: () => () => {},
    catalogPaths: () => [],
    onRefreshed: () => {},
    conversion: notConverted,
  });
  await copies.recorder.settled();
  settleProjection.mockClear();
  projection = settle;
  return { copies, settleProjection, edit: () => edit('id' as DocId) };
}

test('settled waits for a resync retry the projection has not let through yet', async () => {
  let calls = 0;
  const rig = await resyncRig(async () => ++calls >= 3);
  rig.edit();
  await rig.copies.recorder.settled();
  expect(rig.settleProjection).toHaveBeenCalledTimes(3);
});

test('a newer edit keeps its full retry budget when an older attempt fails after it', async () => {
  const { promise: first, resolve: releaseFirst } = Promise.withResolvers<boolean>();
  let calls = 0;
  const rig = await resyncRig(() => (++calls === 1 ? first : Promise.resolve(false)));
  rig.edit();
  const draining = rig.copies.recorder.settled();
  await vi.waitFor(() => expect(rig.settleProjection).toHaveBeenCalledTimes(1));
  rig.edit();
  releaseFirst(false);
  await draining;
  await rig.copies.recorder.settled();
  expect(rig.settleProjection).toHaveBeenCalledTimes(4);
});

test('a brain with no skills at startup waits on the folder projection only for its first resync', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-pairing-')));
  roots.push(root);
  const settleProjection = vi.fn(async () => true);
  const copies = createFolderSkillCopies({ brainDir: root, contentDir: root, settleProjection });
  closers.push(() => copies.close());
  copies.startResync({
    skillsHome: join(root, 'home'),
    pathForId: () => undefined,
    onAppended: () => () => {},
    onCatalogChange: () => () => {},
    catalogPaths: () => [],
    onRefreshed: () => {},
    conversion: notConverted,
  });

  await copies.recorder.settled();

  expect(settleProjection).toHaveBeenCalledTimes(1);
});

test('a same-hash copy present at startup stays paired when the canonical changes before the first resync', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-pairing-')));
  roots.push(root);
  await writeSkillAt(root, '.agents/skills/kept-in-sync', '# Same\n');
  await writeSkillAt(root, '.codex/skills/kept-in-sync', '# Same\n');
  const copies = createFolderSkillCopies({
    brainDir: root,
    contentDir: root,
    settleProjection: async () => true,
  });
  closers.push(() => copies.close());
  copies.startResync({
    skillsHome: join(root, 'home'),
    pathForId: () => undefined,
    onAppended: () => () => {},
    onCatalogChange: () => () => {},
    catalogPaths: () => [],
    onRefreshed: () => {},
    conversion: notConverted,
  });
  const edited = skillText('# Same, edited before the first resync\n');
  writeFileSync(join(root, '.agents/skills/kept-in-sync/SKILL.md'), edited);

  await copies.recorder.settled();

  expect(await readFile(join(root, '.codex/skills/kept-in-sync/SKILL.md'), 'utf8')).toBe(edited);
  const recorded = await ledger({
    root,
    folder: root,
    ledgerPath: join(brainLockDir(root), 'skill-placements.json'),
  });
  expect(recorded.skills[NAME]?.map((entry) => entry.path)).toEqual(['.codex/skills/kept-in-sync']);
});

async function conversionRig(box: Folder) {
  const conversions: { readonly given: string[]; readonly recorded: string[] }[] = [];
  let edit: (id: DocId) => void = () => {};
  const copies = createFolderSkillCopies({
    brainDir: box.folder,
    contentDir: box.folder,
    settleProjection: async () => true,
  });
  closers.push(() => copies.close());
  copies.startResync({
    skillsHome: join(box.root, 'home'),
    pathForId: () => `.agents/skills/${NAME}/SKILL.md`,
    onAppended: (listener) => {
      edit = listener;
      return () => {};
    },
    onCatalogChange: () => () => {},
    catalogPaths: () => [],
    onRefreshed: () => {},
    conversion: {
      converted: async () => false,
      convert: async (rows) => {
        conversions.push({
          given: rows.map((row) => row.copyPath).sort(),
          recorded: recordedSkillCopies(box.folder, box.folder)
            .map((row) => row.copyPath)
            .sort(),
        });
        return false;
      },
      markConverted: async () => {},
    },
  });
  await copies.recorder.settled();
  return {
    conversions,
    edit: async () => {
      edit('id' as DocId);
      await copies.recorder.settled();
    },
  };
}

test('a recorded copy whose skill folder links outside the folder holds the copy-to-link conversion', async () => {
  const box = await folder();
  const outsideSkill = await writeSkillAt(box.root, `elsewhere/${NAME}`, '# New\n');
  await mkdir(join(box.folder, '.agents/skills'), { recursive: true });
  await symlink(join(box.root, 'elsewhere', NAME), join(box.folder, '.agents/skills', NAME));
  const stale = await writeSkillAt(box.folder, `.codex/skills/${NAME}`, '# Old\n');
  expect(stale).not.toBe(outsideSkill);
  await recordSkillPlacement(box.folder, NAME, {
    path: `.codex/skills/${NAME}`,
    mode: 'copy',
    hash: stale,
  });

  const rig = await conversionRig(box);

  expect(rig.conversions).toEqual([]);
  expect(await readFile(join(box.folder, '.codex/skills', NAME, 'SKILL.md'), 'utf8')).toContain(
    '# Old',
  );
  expect((await ledger(box)).skills[NAME]).toEqual([
    { path: `.codex/skills/${NAME}`, mode: 'copy', hash: stale },
  ]);
});

test('once a refused refresh stops holding it, the copy-to-link conversion is given the copies recorded at startup and not a copy paired while it was held', async () => {
  const box = await folder();
  await writeSkillAt(box.folder, `.agents/skills/${NAME}`, '# New\n');
  await writeFile(join(box.root, 'outside.md'), 'outside\n');
  const outsideLink = join(box.folder, '.agents/skills', NAME, 'outside.md');
  await symlink(join(box.root, 'outside.md'), outsideLink);
  const stale = await writeSkillAt(box.folder, `.codex/skills/${NAME}`, '# Old\n');
  await recordSkillPlacement(box.folder, NAME, {
    path: `.codex/skills/${NAME}`,
    mode: 'copy',
    hash: stale,
  });
  const rig = await conversionRig(box);
  expect(rig.conversions).toEqual([]);

  await writeSkillAt(box.folder, `.opencode/skills/${NAME}`, '# New\n');
  await rig.edit();
  expect(rig.conversions).toEqual([]);
  expect(recordedSkillCopies(box.folder, box.folder).map((row) => row.copyPath)).toContain(
    `.opencode/skills/${NAME}`,
  );

  await rm(outsideLink);
  await rig.edit();

  expect(rig.conversions).toHaveLength(1);
  expect(rig.conversions[0]?.given).toEqual([`.codex/skills/${NAME}`]);
  expect(rig.conversions[0]?.recorded).toContain(`.opencode/skills/${NAME}`);
});

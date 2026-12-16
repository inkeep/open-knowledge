import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PluginUpstream } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getLogger } from './logger.ts';
import {
  bundleSelfIdentifiesAsPack,
  createSkillProvenance,
  type SkillProvenance,
  skillsLockPath,
  skillsLockRecords,
  transferSkillLockEntry,
} from './skill-provenance.ts';
import { readSkillsLockFile } from './skills-lock-store.ts';

let root: string;
let brainDir: string;
let home: string;
let plugins: Map<string, PluginUpstream>;

const provenance = (): SkillProvenance =>
  createSkillProvenance({
    projectDir: brainDir,
    contentDir: brainDir,
    skillsHome: home,
    pluginSkillsByName: () => plugins,
    log: getLogger('skill-provenance-test'),
  });

const writeLock = (path: string, skills: Record<string, unknown>) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ schema: 1, skills }));
};

const brainLock = () => readSkillsLockFile(skillsLockPath(brainDir)).skills;

const row = (name: string, hash: string | undefined, absDir = join(brainDir, name)) => ({
  scope: 'project' as const,
  name,
  absDir,
  contentHash: async () => hash,
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-skill-provenance-'));
  brainDir = join(root, 'project');
  home = join(root, 'home');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  plugins = new Map();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('skill provenance lock writes', () => {
  test('an import records its provenance and is found again by its upstream hash', async () => {
    const skills = provenance();

    await skills.recordImport('project', {
      name: 'demo',
      source: 'acme/skills',
      contentHash: 'a'.repeat(64),
      files: ['references/guide.md'],
      localHash: 'b'.repeat(64),
      skill: 'demo',
    });

    expect(brainLock().demo).toMatchObject({
      source: 'acme/skills',
      contentHash: 'a'.repeat(64),
      files: ['references/guide.md'],
      localHash: 'b'.repeat(64),
      skill: 'demo',
    });
    expect(await skills.importedByHash('project', 'a'.repeat(64))).toBe('demo');
    expect(await skills.importedByHash('global', 'a'.repeat(64))).toBeUndefined();
  });

  test('a rename moves the entry, baseline included, to the new name with the new local hash', async () => {
    writeLock(skillsLockPath(brainDir), {
      foo: {
        source: 'acme',
        contentHash: 'c',
        localHash: 'old',
        baselineRef: 'a.capture-1',
        importedAt: '2026-10-01T00:00:00Z',
      },
    });

    await provenance().rekey('project', 'foo', 'bar', 'new');

    expect(brainLock()).toEqual({
      bar: {
        source: 'acme',
        contentHash: 'c',
        localHash: 'new',
        baselineRef: 'a.capture-1',
        importedAt: '2026-10-01T00:00:00Z',
      },
    });
  });

  test('renaming a skill with no recorded import records nothing', async () => {
    writeLock(skillsLockPath(brainDir), {});

    await provenance().rekey('project', 'foo', 'bar', 'new');

    expect(brainLock()).toEqual({});
  });

  test('a skill named like an object property is never taken for a recorded import', async () => {
    writeLock(skillsLockPath(brainDir), {});

    await provenance().rekey('project', 'constructor', 'renamed', 'new');
    const moved = await transferSkillLockEntry(
      skillsLockRecords(skillsLockPath(brainDir)),
      skillsLockRecords(skillsLockPath(home, 'global')),
      'global',
      'constructor',
    );

    expect(moved).toBe(false);
    expect(brainLock()).toEqual({});
    expect(await provenance().listPass().fields(row('constructor', 'x'))).toEqual({});
  });

  test('an import over a lock that cannot be read is refused and leaves the file as it was', async () => {
    mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
    writeFileSync(skillsLockPath(brainDir), '{ not json');

    await expect(
      provenance().recordImport('project', {
        name: 'demo',
        source: 'acme/skills',
        contentHash: 'a',
        files: [],
      }),
    ).rejects.toThrow('Refusing to rewrite');
    expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe('{ not json');
  });

  test('a transfer to global moves the entry between locks and drops its baseline', async () => {
    writeLock(skillsLockPath(brainDir), {
      foo: {
        source: 'acme',
        contentHash: 'c',
        baselineRef: 'abc',
        importedAt: '2026-10-01T00:00:00Z',
      },
    });

    const moved = await transferSkillLockEntry(
      skillsLockRecords(skillsLockPath(brainDir)),
      skillsLockRecords(skillsLockPath(home, 'global')),
      'global',
      'foo',
      'bar',
    );

    expect(moved).toBe(true);
    expect(brainLock()).toEqual({});
    expect(readSkillsLockFile(skillsLockPath(home, 'global')).skills).toEqual({
      bar: { source: 'acme', contentHash: 'c', importedAt: '2026-10-01T00:00:00Z' },
    });
  });
});

describe('skill provenance list fields', () => {
  test('a recorded import carries its origin, and Modified once its bytes differ', async () => {
    writeLock(skillsLockPath(brainDir), {
      foo: {
        source: 'someone/skill-repo',
        contentHash: 'a',
        localHash: 'b',
        importedAt: '2026-10-01T00:00:00.000Z',
        autoUpdate: false,
      },
    });
    const pass = provenance().listPass();

    expect(await pass.fields(row('foo', 'b'))).toEqual({
      origin: {
        source: 'someone/skill-repo',
        publisher: null,
        skill: null,
        importedAt: '2026-10-01T00:00:00.000Z',
        autoUpdate: false,
      },
    });
    expect((await pass.fields(row('foo', 'edited'))).modified).toBe(true);
    expect(await pass.fields(row('authored', 'x'))).toEqual({});
  });

  test('a plugin-provided copy is Modified only after it changes from its first-seen bytes', async () => {
    const pluginHome = join(root, 'plugin-cache', 'tool');
    mkdirSync(pluginHome, { recursive: true });
    plugins.set('tool', {
      source: pluginHome,
      plugin: 'kit',
      marketplace: 'acme-market',
      provider: 'claude',
      contentHash: 'upstream',
      home: pluginHome,
    });
    mkdirSync(join(brainDir, 'tool'));

    const first = provenance().listPass();
    expect(await first.fields(row('tool', 'local-1'))).toMatchObject({
      origin: { source: pluginHome, skill: 'tool', autoUpdate: false },
    });
    expect((await first.fields(row('tool', 'local-1'))).modified).toBeUndefined();
    first.flush();

    const second = provenance().listPass();
    expect((await second.fields(row('tool', 'local-2'))).modified).toBe(true);
  });

  test("the plugin's own folder carries the plugin identity and no origin", async () => {
    const pluginHome = join(root, 'plugin-cache', 'tool');
    mkdirSync(pluginHome, { recursive: true });
    plugins.set('tool', {
      source: pluginHome,
      plugin: 'kit',
      marketplace: 'acme-market',
      provider: 'claude',
      contentHash: 'upstream',
      repositoryUrl: 'https://github.com/acme/kit',
      home: pluginHome,
    });

    expect(
      await provenance()
        .listPass()
        .fields(row('tool', 'x', pluginHome)),
    ).toEqual({
      plugin: {
        name: 'kit',
        marketplace: 'acme-market',
        provider: 'claude',
        url: 'https://github.com/acme/kit',
      },
    });
  });

  test('a brain skill inside an enabled repo-marketplace plugin carries that plugin', async () => {
    mkdirSync(join(brainDir, '.claude-plugin'), { recursive: true });
    writeFileSync(
      join(brainDir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({ name: 'repo-mkt', plugins: [{ name: 'tools', source: './.claude' }] }),
    );
    const skillDir = join(brainDir, '.claude', 'skills', 'served');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(brainDir, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'tools@repo-mkt': true } }),
    );

    expect(
      await provenance()
        .listPass()
        .fields(row('served', 'x', skillDir)),
    ).toEqual({
      plugin: { name: 'tools', marketplace: 'repo-mkt', provider: 'claude', url: null },
    });
    expect(
      await provenance()
        .listPass()
        .fields({ ...row('served', 'x', skillDir), scope: 'global' }),
    ).toEqual({});
  });

  test('a lock that cannot be read is reported once per list pass, and its skills list without provenance', async () => {
    mkdirSync(skillsLockPath(brainDir), { recursive: true });
    const log = getLogger('skill-provenance-test');
    const warn = vi.spyOn(log, 'warn');
    const pass = createSkillProvenance({
      projectDir: brainDir,
      contentDir: brainDir,
      skillsHome: home,
      pluginSkillsByName: () => plugins,
      log,
    }).listPass();

    expect(await pass.fields(row('foo', 'x'))).toEqual({});
    expect(await pass.fields(row('bar', 'x'))).toEqual({});
    expect(
      warn.mock.calls.filter(
        ([fields]) => (fields as { event?: string }).event === 'skill-provenance.lock-read-failed',
      ),
    ).toHaveLength(1);
    warn.mockRestore();
  });

  test('only a brain import whose recorded version the history holds lists as revertable, from one lookup per list pass', async () => {
    const imported = (baselineRef?: string) => ({
      source: 'acme/skills',
      contentHash: 'a',
      importedAt: '2026-10-01T00:00:00.000Z',
      ...(baselineRef === undefined ? {} : { baselineRef }),
    });
    const nodeRef = 'f'.repeat(40);
    writeLock(skillsLockPath(brainDir), {
      held: imported('a.held'),
      gone: imported('a.gone'),
      node: imported(nodeRef),
      none: imported(),
    });
    writeLock(skillsLockPath(home, 'global'), { held: imported('a.held') });
    const lookups: { readonly name: string; readonly baselineRef?: string }[][] = [];
    const pass = createSkillProvenance({
      projectDir: brainDir,
      contentDir: brainDir,
      skillsHome: home,
      pluginSkillsByName: () => plugins,
      log: getLogger('skill-provenance-test'),
      revertableSkills: async (lock) => {
        lookups.push([...lock]);
        return new Set(['held']);
      },
    }).listPass();
    const revertable = async (name: string, scope: 'project' | 'global' = 'project') =>
      (await pass.fields({ ...row(name, 'x'), scope })).revertable;

    expect(await revertable('held')).toBe(true);
    expect(await revertable('gone')).toBeUndefined();
    expect(await revertable('node')).toBeUndefined();
    expect(await revertable('none')).toBeUndefined();
    expect(await revertable('authored')).toBeUndefined();
    expect(await revertable('held', 'global')).toBeUndefined();
    expect(lookups).toEqual([
      [
        { name: 'held', baselineRef: 'a.held' },
        { name: 'gone', baselineRef: 'a.gone' },
        { name: 'node', baselineRef: nodeRef },
        { name: 'none' },
      ],
    ]);
    expect((await provenance().listPass().fields(row('held', 'x'))).revertable).toBeUndefined();
  });

  test('a failed baseline lookup lists the skill with its origin but not revertable, and is reported once per pass', async () => {
    writeLock(skillsLockPath(brainDir), {
      foo: {
        source: 'acme/skills',
        contentHash: 'a',
        importedAt: '2026-10-01T00:00:00.000Z',
        baselineRef: 'a.held',
      },
      bar: {
        source: 'acme/skills',
        contentHash: 'b',
        importedAt: '2026-10-01T00:00:00.000Z',
        baselineRef: 'a.other',
      },
    });
    const log = getLogger('skill-provenance-test');
    const warn = vi.spyOn(log, 'warn');
    const pass = createSkillProvenance({
      projectDir: brainDir,
      contentDir: brainDir,
      skillsHome: home,
      pluginSkillsByName: () => plugins,
      log,
      revertableSkills: () => Promise.reject(new Error('history unavailable')),
    }).listPass();

    expect(await pass.fields(row('foo', 'x'))).toEqual({
      origin: {
        source: 'acme/skills',
        publisher: null,
        skill: null,
        importedAt: '2026-10-01T00:00:00.000Z',
        autoUpdate: null,
      },
    });
    expect((await pass.fields(row('bar', 'x'))).revertable).toBeUndefined();
    expect(
      warn.mock.calls.filter(
        ([fields]) =>
          (fields as { event?: string }).event === 'skill-provenance.baseline-lookup-failed',
      ),
    ).toHaveLength(1);
    warn.mockRestore();
  });

  test('a corrupt lock lists no origin and is left untouched', async () => {
    mkdirSync(dirname(skillsLockPath(brainDir)), { recursive: true });
    writeFileSync(skillsLockPath(brainDir), '{ not json');

    expect(await provenance().listPass().fields(row('foo', 'x'))).toEqual({});
    expect(readFileSync(skillsLockPath(brainDir), 'utf-8')).toBe('{ not json');
  });
});

describe('bundleSelfIdentifiesAsPack', () => {
  test('reads metadata.pack in frontmatter that follows a byte-order mark', () => {
    const dir = join(root, 'bom-pack');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      '\uFEFF---\nname: note-taking\nmetadata:\n  pack: "plain-notes"\n---\n',
    );

    expect(bundleSelfIdentifiesAsPack(dir)).toBe(true);
  });
});

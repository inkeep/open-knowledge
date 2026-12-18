import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeSkillCompanion, INSTALLED_SKILLS_REL } from '@inkeep/openknowledge-core';
import {
  parseSkillDir,
  SKILLS_LOCK_REL,
  SKILLS_LOCK_SCHEMA_VERSION,
} from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { readInstalledSkills, recordSkillInstall } from './installed-skills-marker.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import { createMachineSkillOperations, machineSkillForHost } from './machine-skill-operations.ts';
import { readonlySkill, skillCopyFixture } from './skill-copy-fixture.test-helper.ts';
import { readSkillMoveRetention, recordSkillMoveRetention } from './skill-move-retained-store.ts';
import { mutateSkillPlacementsStore } from './skill-placements-store.ts';

const parseFaults = vi.hoisted(() => ({ unreadableDir: '' }));
const readFaults = vi.hoisted(() => ({ unreadablePath: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (path: unknown, ...rest: unknown[]) => {
      if (path === readFaults.unreadablePath) {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
    },
  };
});

vi.mock('@inkeep/openknowledge-core/skills-catalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/skills-catalog')>();
  return {
    ...actual,
    parseSkillDir: (dir: string) => {
      if (dir === parseFaults.unreadableDir) {
        throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
      }
      return actual.parseSkillDir(dir);
    },
  };
});

const ALPHA = '---\nname: alpha\ndescription: Alpha.\n---\n# Alpha\n';
const REPLACED = '---\nname: alpha\ndescription: Replaced.\n---\n# Replaced\n';
const BINARY = Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]);

let home: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-operations-')));
});

afterEach(async () => {
  parseFaults.unreadableDir = '';
  readFaults.unreadablePath = '';
  await rm(home, { recursive: true, force: true });
});

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function installAlpha(rootRel: string, skillMd = ALPHA): string {
  const dir = join(home, rootRel, 'alpha');
  write(join(dir, 'SKILL.md'), skillMd);
  write(join(dir, 'references', 'guide.md'), '# Guide\n');
  return dir;
}

function operations() {
  return createMachineSkillOperations(createMachineSkillCatalog(home));
}

describe('reading a machine skill', () => {
  test('returns the SKILL.md text and the bytes of every bundled file', async () => {
    const dir = installAlpha('.claude/skills');
    write(join(dir, 'logo.png'), BINARY);

    const bundle = await operations().readBundle('alpha');

    expect(bundle).toEqual({
      ok: true,
      skillMd: ALPHA,
      files: [
        { path: 'logo.png', bytes: BINARY },
        { path: 'references/guide.md', bytes: Buffer.from('# Guide\n') },
      ],
    });
  });

  test('refuses an invalid name and reports a missing skill or file', async () => {
    installAlpha('.claude/skills');
    const ops = operations();

    expect(await ops.readSkill('Not Valid')).toMatchObject({ ok: false, status: 400 });
    expect(await ops.readSkill('absent')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill not found.',
    });
    expect(await ops.readFile('alpha', 'references/absent.md')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill file not found.',
    });
    expect(await ops.readFile('alpha', '../escape.md')).toMatchObject({
      ok: false,
      status: 400,
      title: 'Invalid skill file path.',
    });
  });
});

describe('importing an inline machine skill', () => {
  const bundle = async (skillMd: string) => ({
    scope: 'global' as const,
    source: 'project:alpha',
    skill: 'alpha',
    files: [{ path: 'SKILL.md', text: skillMd }],
    companions: [await encodeSkillCompanion('logo.png', new Uint8Array(BINARY))],
  });

  test('creates the skill with every file and records the install', async () => {
    mkdirSync(join(home, '.claude'));
    const request = await bundle(ALPHA);

    const imported = await operations().importInline(request, request.files);

    if (!imported.ok) throw new Error(imported.title);
    expect(imported.success).toMatchObject({ name: 'alpha', created: true });
    const dir = join(home, dirname(imported.success.path));
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(dir, 'logo.png'))).toEqual(BINARY);
    expect(
      JSON.parse(readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8')).skills.alpha,
    ).toMatchObject({ scope: 'global' });
  });

  test('refuses to replace an existing skill unless asked', async () => {
    const dir = installAlpha('.claude/skills');
    const request = await bundle(REPLACED);

    const imported = await operations().importInline(request, request.files);

    expect(imported).toEqual({
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:document-already-exists',
      title: 'A skill named alpha already exists.',
    });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test('a replace that fails after placing the new bundle restores the old skill', async () => {
    const dir = installAlpha('.claude/skills');
    write(join(home, ...INSTALLED_SKILLS_REL), 'not an installed-skills marker');
    const request = { ...(await bundle(REPLACED)), replace: true };

    await expect(operations().importInline(request, request.files)).rejects.toThrow(
      /Refusing to rewrite/,
    );

    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(dir, 'references', 'guide.md'), 'utf-8')).toBe('# Guide\n');
    expect(existsSync(join(dir, 'logo.png'))).toBe(false);
  });
});

describe('deleting a machine skill', () => {
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a failed deletion preserves an original folder and its modes',
    async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.claude/skills');
      chmodSync(source, 0o755);
      const files = ['SKILL.md', 'references/guide.md', 'run.sh'].map((rel) => {
        const path = join(source, rel);
        return { path, bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
      });
      const marker = join(root, ...INSTALLED_SKILLS_REL);
      mkdirSync(dirname(marker), { recursive: true });
      writeFileSync(marker, '{invalid');
      const ops = createMachineSkillOperations(createMachineSkillCatalog(root));
      expect(ops.findDir('readonly-source', 'claude')).toBe('.claude/skills/readonly-source');

      await expect(ops.deleteSkill('readonly-source', 'claude')).rejects.toThrow(
        'Refusing to rewrite',
      );

      for (const { path, bytes, mode } of files) {
        expect(readFileSync(path)).toEqual(bytes);
        expect(statSync(path).mode & 0o777).toBe(mode);
      }
      expect(statSync(source).mode & 0o777).toBe(0o755);
      expect(statSync(join(source, 'references')).mode & 0o777).toBe(0o555);
      expect(readdirSync(dirname(source))).toEqual(['readonly-source']);
      expect(readFileSync(marker, 'utf8')).toBe('{invalid');
    },
  );

  test('removes every copy and reports that it existed', async () => {
    const dir = installAlpha('.claude/skills');

    expect(await operations().deleteSkill('alpha')).toEqual({
      ok: true,
      existed: true,
      path: '.claude/skills/alpha',
    });
    expect(existsSync(dir)).toBe(false);
  });

  test('reports a skill that was never there without failing', async () => {
    expect(await operations().deleteSkill('alpha')).toEqual({
      ok: true,
      existed: false,
      path: 'alpha',
    });
  });

  test('removes the copy left in the old skill store with the editor copies', async () => {
    const claude = installAlpha('.claude/skills');
    const legacy = installAlpha('.openknowledge/skills', REPLACED);

    expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
  });

  test('a delete bound to a content hash also removes the copy in the old skill store', async () => {
    const claude = installAlpha('.claude/skills');
    const legacy = installAlpha('.openknowledge/skills', REPLACED);
    const ops = operations();

    expect(await ops.deleteSkill('alpha', undefined, ops.find('alpha')?.contentHash)).toMatchObject(
      { ok: true, existed: true },
    );
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(legacy)).toBe(false);
  });

  test('a delete leaves an old skill store entry it cannot admit and removes the editor copies', async () => {
    const claude = installAlpha('.claude/skills');
    const elsewhere = installAlpha('dotfiles/old-store');
    mkdirSync(join(home, '.openknowledge/skills'), { recursive: true });
    const legacy = join(home, '.openknowledge/skills/alpha');
    symlinkSync(elsewhere, legacy);

    expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(join(legacy, 'SKILL.md'))).toBe(true);
  });

  test('a delete removes a skill link whose target is outside home and keeps the target', async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), 'ok-machine-skill-target-')));
    try {
      write(join(outside, 'alpha', 'SKILL.md'), ALPHA);
      mkdirSync(join(home, '.claude/skills'), { recursive: true });
      const link = join(home, '.claude/skills/alpha');
      symlinkSync(join(outside, 'alpha'), link, process.platform === 'win32' ? 'junction' : 'dir');

      expect(operations().select('alpha', 'claude')).toBeUndefined();
      expect(await operations().deleteSkill('alpha')).toMatchObject({ ok: true, existed: true });
      expect(existsSync(link)).toBe(false);
      expect(readFileSync(join(outside, 'alpha', 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a host-qualified delete leaves the copy in the old skill store', async () => {
    installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills');
    const legacy = installAlpha('.openknowledge/skills');

    expect(await operations().deleteSkill('alpha', 'claude')).toMatchObject({ ok: true });
    expect(existsSync(agents)).toBe(true);
    expect(existsSync(legacy)).toBe(true);
  });

  test('a host-qualified delete removes only that host and leaves the other copy', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills', REPLACED);

    const deleted = await operations().deleteSkill('alpha', 'claude');

    expect(deleted).toEqual({ ok: true, existed: true, path: '.claude/skills/alpha' });
    expect(existsSync(claude)).toBe(false);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a content hash removes every identical copy', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills');
    const ops = operations();
    const hash = ops.find('alpha')?.contentHash;

    expect(await ops.deleteSkill('alpha', undefined, hash)).toMatchObject({
      ok: true,
      existed: true,
    });
    expect(existsSync(claude)).toBe(false);
    expect(existsSync(agents)).toBe(false);
  });

  test('a delete bound to a content hash removes nothing when a copy differs from it', async () => {
    const claude = installAlpha('.claude/skills');
    const agents = installAlpha('.agents/skills', REPLACED);
    const ops = operations();
    const hash = ops.find('alpha', 'claude')?.contentHash;

    expect(await ops.deleteSkill('alpha', undefined, hash)).toMatchObject({
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:disk-divergence',
      detail: 'The copy for agents differs from the verified one.',
    });
    expect(readFileSync(join(claude, 'SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(readFileSync(join(agents, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a stale content hash removes nothing', async () => {
    const dir = installAlpha('.claude/skills');
    const ops = operations();
    const hash = ops.find('alpha')?.contentHash;
    write(join(dir, 'SKILL.md'), REPLACED);

    expect(await operations().deleteSkill('alpha', undefined, hash)).toMatchObject({
      ok: false,
      status: 409,
      detail: 'The copy for claude differs from the verified one.',
    });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toBe(REPLACED);
  });

  test('a delete bound to a content hash removes nothing beside an unreadable folder of that name', async () => {
    const claude = installAlpha('.claude/skills');
    const stray = join(home, '.agents/skills/alpha');
    write(join(stray, 'notes.txt'), 'not a skill\n');
    const ops = operations();

    expect(await ops.deleteSkill('alpha', undefined, ops.find('alpha')?.contentHash)).toMatchObject(
      {
        ok: false,
        status: 409,
        detail: 'The skill folder for agents could not be verified.',
      },
    );
    expect(existsSync(join(claude, 'SKILL.md'))).toBe(true);
    expect(readFileSync(join(stray, 'notes.txt'), 'utf-8')).toBe('not a skill\n');
  });

  test('a host the skill is not on is not found', async () => {
    installAlpha('.claude/skills');

    expect(await operations().deleteSkill('alpha', 'cursor')).toMatchObject({
      ok: false,
      status: 404,
      title: 'Skill not found.',
    });
  });
});

describe('choosing the folder a machine skill file is read from', () => {
  const BETA = '---\nname: beta\ndescription: Beta.\n---\n# Beta\n';

  function installOthers(count: number): void {
    for (let index = 0; index < count; index++) {
      write(join(home, '.claude/skills', `other-${index}`, 'SKILL.md'), BETA);
    }
  }

  function fromFullScan(name: string, host?: string) {
    return operations()
      .scan()
      .find((skill) => skill.name === name && (host === undefined || skill.hosts.includes(host)));
  }

  function expectSameAsFullScan(name: string, hosts: readonly (string | undefined)[]): void {
    const ops = operations();
    for (const host of hosts) expect(ops.find(name, host)).toEqual(fromFullScan(name, host));
  }

  test('identical copies read from the editor folder that ranks first, and each copy by its host', () => {
    installOthers(3);
    installAlpha('.cursor/skills');
    installAlpha('.claude/skills');
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'claude')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expect(ops.findDir('alpha', 'codex')).toBeNull();
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor', 'codex']);
  });

  test('the shared agents folder ranks above every editor folder', () => {
    installAlpha('.claude/skills');
    installAlpha('.agents/skills');

    expect(operations().findDir('alpha')).toBe('.agents/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'agents', 'claude']);
  });

  test('a copy that differs is still read by its host, and the default stays the first-ranked folder', () => {
    installOthers(2);
    installAlpha('.claude/skills');
    installAlpha('.cursor/skills', REPLACED);
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expect(
      readFileSync(join(home, ops.findDir('alpha', 'cursor') ?? '', 'SKILL.md'), 'utf-8'),
    ).toBe(REPLACED);
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  function linkAlpha(target: string) {
    const link = join(home, '.cursor/skills/alpha');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return link;
  }

  test('a linked copy is read through its own host folder', () => {
    const source = installAlpha('.claude/skills');
    linkAlpha(source);
    const ops = operations();

    expect(ops.findDir('alpha')).toBe('.claude/skills/alpha');
    expect(ops.findDir('alpha', 'cursor')).toBe('.cursor/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  test('a shared folder linked from a host is readable but cannot be renamed outside a skill root', async () => {
    const shared = installAlpha('shared-store');
    linkAlpha(shared);
    const ops = operations();

    expect(ops.select('alpha', 'cursor')).toMatchObject({
      preferred: true,
      row: ops.select('alpha')?.row,
    });
    expect(await ops.readSkill('alpha', 'cursor')).toMatchObject({ ok: true, raw: ALPHA });
    expect(await ops.renameSkill('alpha', 'beta', {}, 'cursor')).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(readFileSync(join(shared, 'SKILL.md'), 'utf8')).toBe(ALPHA);
  });

  test('renaming a real folder leaves an identical link to a separate shared folder alone', async () => {
    installAlpha('.agents/skills');
    const shared = installAlpha('shared-store');
    const link = linkAlpha(shared);
    const ops = operations();

    expect(ops.select('alpha', 'cursor')).toMatchObject({
      preferred: false,
      row: { dir: '.cursor/skills/alpha', hosts: ['cursor'] },
    });
    expect(await ops.renameSkill('alpha', 'beta', {}, 'agents')).toMatchObject({ ok: true });
    expect(await realpath(link)).toBe(shared);
    expect(existsSync(join(home, '.cursor/skills/beta'))).toBe(false);
  });

  test('a linked host follows its physical copy until the link disappears after the scan', async () => {
    installAlpha('.agents/skills');
    const link = linkAlpha(installAlpha('.claude/skills'));
    const group = operations().find('alpha');
    assert.isDefined(group);
    expect(machineSkillForHost(home, group, 'cursor')?.dir).toBe('.claude/skills/alpha');

    await rm(link, { recursive: true });

    expect(machineSkillForHost(home, group, 'cursor')).toBeUndefined();
    expect(machineSkillForHost(home, group, 'claude')?.hosts).toEqual(['claude']);
  });

  test('the source chosen for the skill is read when no host is named', async () => {
    installAlpha('.claude/skills');
    installAlpha('.cursor/skills');
    await mutateSkillPlacementsStore(home, (store) => {
      store.sources = { ...store.sources, alpha: 'cursor' };
    });

    expect(operations().findDir('alpha')).toBe('.cursor/skills/alpha');
    expectSameAsFullScan('alpha', [undefined, 'claude', 'cursor']);
  });

  test('a folder whose name only differs in case, or a skill that is not installed, is not found', () => {
    installOthers(2);
    installAlpha('.claude/skills');
    const ops = operations();

    expect(ops.findDir('Alpha')).toBeNull();
    expect(ops.findDir('absent')).toBeNull();
    expectSameAsFullScan('Alpha', [undefined, 'claude']);
    expectSameAsFullScan('absent', [undefined]);
  });
});

describe('renaming a machine skill', () => {
  const priorInstall = {
    scope: 'global' as const,
    hosts: ['agents', 'claude'],
    scripts: false,
    installedAt: '2026-10-28T00:00:00.000Z',
  };

  test('renaming without a host rewrites references and keeps a diverged editor copy', async () => {
    installAlpha('.agents/skills');
    const fork = installAlpha('.claude/skills', REPLACED);
    const caller = join(home, '.agents/skills/caller/SKILL.md');
    write(caller, '---\nname: caller\ndescription: Caller.\n---\nRun /alpha.\n');
    await recordSkillInstall(home, 'alpha', priorInstall);

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(readFileSync(caller, 'utf8')).toContain('Run /beta.');
    expect(readFileSync(join(fork, 'SKILL.md'), 'utf8')).toBe(REPLACED);
    expect(existsSync(join(home, '.claude/skills/beta'))).toBe(false);
    expect(readInstalledSkills(home).skills).toEqual({
      beta: { ...priorInstall, hosts: ['agents'] },
    });
  });

  test.each(['agents', 'claude'])(
    'renaming the %s copy leaves an identical folder at the other host',
    async (host) => {
      const other = host === 'agents' ? 'claude' : 'agents';
      installAlpha('.agents/skills');
      installAlpha('.claude/skills');
      const recorded = { ...priorInstall, hosts: ['agents', 'claude', 'cursor'] };
      await recordSkillInstall(home, 'alpha', recorded);

      const renamed = await operations().renameSkill('alpha', 'beta', {}, host);

      expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
      expect(existsSync(join(home, `.${host}/skills/alpha`))).toBe(false);
      expect(readFileSync(join(home, `.${host}/skills/beta/SKILL.md`), 'utf8')).toContain(
        'name: beta\n',
      );
      expect(readFileSync(join(home, `.${other}/skills/alpha/SKILL.md`), 'utf8')).toBe(ALPHA);
      expect(existsSync(join(home, `.${other}/skills/beta`))).toBe(false);
      expect(existsSync(join(home, '.cursor/skills/beta'))).toBe(false);
      const records = readInstalledSkills(home).skills;
      expect(records.beta?.hosts).toEqual([host]);
      expect(records.alpha).toEqual(host === 'agents' ? undefined : recorded);
    },
  );

  test.each([
    {
      matches: true,
      detail:
        '.claude/skills/beta is a copy this server retained on 2026-01-01T00:00:00.000Z when a move of "project:beta" failed to remove the source.',
      ledger: 'record',
    },
    {
      matches: false,
      detail: 'Delete or rename it first; this move will not overwrite it.',
      ledger: 'none',
    },
  ])(
    'a rename onto a skill the ledger recorded as retained (matching: $matches) answers with that ledger',
    async ({ matches, detail, ledger }) => {
      installAlpha('.claude/skills');
      const betaDir = join(home, '.claude/skills/beta');
      write(join(betaDir, 'SKILL.md'), '---\nname: beta\ndescription: Beta.\n---\n# Beta\n');
      const hash = parseSkillDir(betaDir)?.contentHash;
      expect(hash).toBeDefined();
      await recordSkillMoveRetention(home, 'global', 'beta', {
        retainedAt: '2026-01-01T00:00:00.000Z',
        from: 'project:beta',
        to: 'global:beta',
        sourceState: 'intact',
        reason: 'source removal failed',
        retainedContentHash: matches ? (hash ?? '') : 'a-different-copy',
      });

      const renamed = await operations().renameSkill('alpha', 'beta', {});

      expect(renamed).toMatchObject({
        ok: false,
        status: 409,
        detail: expect.stringContaining(detail),
      });
      expect(readSkillMoveRetention(home, 'global', 'beta').state).toBe(ledger);
      expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(ALPHA);
    },
  );

  test('re-creates a linked editor copy as a link and a plain copy as a copy under the new name', async () => {
    const canonical = installAlpha('.agents/skills');
    installAlpha('.claude/skills');
    mkdirSync(join(home, '.cursor/skills'), { recursive: true });
    symlinkSync(canonical, join(home, '.cursor/skills/alpha'));

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(lstatSync(join(home, '.claude/skills/beta')).isDirectory()).toBe(true);
    expect(lstatSync(join(home, '.cursor/skills/beta')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, '.cursor/skills/beta/SKILL.md'), 'utf-8')).toContain(
      'name: beta\n',
    );
    expect(
      lstatSync(join(home, '.claude/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
    expect(
      lstatSync(join(home, '.cursor/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  test('a plain rename changes only the name in SKILL.md and keeps every other frontmatter key', async () => {
    const skillMd =
      '---\nname: alpha\ndescription: Alpha.\nallowed-tools: Read, Grep\nlicense: MIT\nmetadata:\n  owner: docs-team\n---\n# Alpha\n';
    installAlpha('.claude/skills', skillMd);

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
    expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(
      skillMd.replace('name: alpha\n', 'name: beta\n'),
    );
  });

  test.each([
    {
      label: 'a description edit',
      edits: { description: 'Beta.' },
      expected: (skillMd: string) =>
        skillMd.replace('name: alpha\n', 'name: beta\n').replace('Alpha.', 'Beta.'),
    },
    {
      label: 'a body edit',
      edits: { body: '# Beta\n' },
      expected: (skillMd: string) =>
        skillMd.replace('name: alpha\n', 'name: beta\n').replace('# Alpha\n', '# Beta\n'),
    },
  ])(
    'a rename with $label changes only what it edits and keeps every other frontmatter key',
    async ({ edits, expected }) => {
      const skillMd =
        '---\nname: alpha\ndescription: Alpha.\nallowed-tools: Read, Grep\nlicense: MIT\nmetadata:\n  pack: tools\n  owner: docs-team\n---\n# Alpha\n';
      installAlpha('.claude/skills', skillMd);

      const renamed = await operations().renameSkill('alpha', 'beta', edits);

      expect(renamed).toMatchObject({ ok: true, bookkeepingFailures: [] });
      expect(renamed).not.toHaveProperty('contentEditError');
      expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(
        expected(skillMd),
      );
    },
  );

  test('an editing rename whose moved SKILL.md cannot be read leaves its bytes unchanged and reports the read', async () => {
    installAlpha('.claude/skills');
    readFaults.unreadablePath = join(home, '.claude/skills/beta/SKILL.md');

    const renamed = await operations().renameSkill('alpha', 'beta', { description: 'Beta.' });

    readFaults.unreadablePath = '';
    expect(renamed).toMatchObject({ ok: true, contentEditError: { stage: 'read' } });
    expect(readFileSync(join(home, '.claude/skills/beta/SKILL.md'), 'utf-8')).toBe(ALPHA);
  });

  test.each([
    ['does not parse', '---\nname: alpha\ndescription: [unclosed\n---\n# Alpha\n', 'parse_failed'],
    [
      'is too large to edit',
      `---\nname: alpha\ndescription: Alpha.\nnotes: ${'x'.repeat(70_000)}\n---\n# Alpha\n`,
      'region_too_large',
    ],
  ])(
    'a plain rename whose frontmatter %s is refused before anything moves and says so',
    async (problem, skillMd, kind) => {
      installAlpha('.claude/skills', skillMd);

      const renamed = await operations().renameSkill('alpha', 'beta', {});

      expect(renamed).toMatchObject({
        ok: false,
        status: 400,
        title: `The frontmatter of "alpha" ${problem}, so the skill was not renamed. Fix its SKILL.md, then rename it again.`,
        detail: expect.stringContaining(kind),
      });
      expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(skillMd);
      expect(
        lstatSync(join(home, '.claude/skills/beta'), { throwIfNoEntry: false }),
      ).toBeUndefined();
    },
  );

  test.each([
    {
      problem: 'does not parse',
      skillMd: '---\nname: alpha\ndescription: [unclosed\n---\n# Alpha\n',
      kind: 'parse_failed',
      edits: { description: 'Beta.' },
    },
    {
      problem: 'is too large to edit',
      skillMd: `---\nname: alpha\ndescription: Alpha.\nnotes: ${'x'.repeat(70_000)}\n---\n# Alpha\n`,
      kind: 'region_too_large',
      edits: { body: '# Beta\n' },
    },
  ])(
    'an editing rename whose frontmatter $problem is refused before anything moves',
    async ({ problem, skillMd, kind, edits }) => {
      const canonical = installAlpha('.agents/skills', skillMd);
      const copy = installAlpha('.claude/skills', skillMd);
      await recordSkillInstall(home, 'alpha', {
        scope: 'global',
        hosts: ['claude'],
        scripts: false,
        installedAt: '2026-10-28T00:00:00.000Z',
      });
      const lockPath = join(home, ...SKILLS_LOCK_REL);
      write(
        lockPath,
        JSON.stringify({
          schema: SKILLS_LOCK_SCHEMA_VERSION,
          skills: {
            alpha: { source: 'acme/kit', contentHash: 'h', importedAt: '2026-01-01T00:00:00.000Z' },
          },
        }),
      );
      const lock = readFileSync(lockPath, 'utf-8');
      const installs = readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8');

      const renamed = await operations().renameSkill('alpha', 'beta', edits);

      expect(renamed).toMatchObject({
        ok: false,
        status: 400,
        title: `The frontmatter of "alpha" ${problem}, so the skill was not renamed. Fix its SKILL.md, then rename it again.`,
        detail: expect.stringContaining(kind),
      });
      expect([canonical, copy].map((dir) => readFileSync(join(dir, 'SKILL.md'), 'utf-8'))).toEqual([
        skillMd,
        skillMd,
      ]);
      expect(
        ['.agents/skills', '.claude/skills'].map((root) =>
          lstatSync(join(home, root, 'beta'), { throwIfNoEntry: false }),
        ),
      ).toEqual([undefined, undefined]);
      expect(readFileSync(lockPath, 'utf-8')).toBe(lock);
      expect(readFileSync(join(home, ...INSTALLED_SKILLS_REL), 'utf-8')).toBe(installs);
    },
  );

  test.each([
    { kind: 'a plain rename', edits: {} },
    { kind: 'an editing rename', edits: { description: 'Beta.' } },
  ])('$kind whose SKILL.md cannot be read is refused before anything moves', async ({ edits }) => {
    installAlpha('.claude/skills');
    const ops = operations();
    expect(await ops.readSkill('alpha')).toMatchObject({ ok: true });
    readFaults.unreadablePath = join(home, '.claude/skills/alpha/SKILL.md');

    const renamed = await ops.renameSkill('alpha', 'beta', edits);

    readFaults.unreadablePath = '';
    expect(renamed).toMatchObject({ ok: false, status: 500, detail: 'READ_ERROR' });
    expect(readFileSync(join(home, '.claude/skills/alpha/SKILL.md'), 'utf-8')).toBe(ALPHA);
    expect(lstatSync(join(home, '.claude/skills/beta'), { throwIfNoEntry: false })).toBeUndefined();
  });

  test('an editing rename whose SKILL.md cannot be written as asked keeps the reason with the failure', async () => {
    installAlpha('.claude/skills');

    const renamed = await operations().renameSkill('alpha', 'beta', {
      description: 'x'.repeat(1025),
    });

    expect(renamed).toMatchObject({
      ok: true,
      contentEditError: {
        stage: 'invalid',
        detail: 'DESCRIPTION_TOO_LONG',
        message: expect.stringContaining('(got 1025)'),
      },
    });
  });

  test('a rename whose moved SKILL.md cannot be read leaves it as it was and reports the read', async () => {
    const dir = join(home, '.claude/skills/alpha');
    write(join(dir, 'manifest.md'), ALPHA);
    symlinkSync('../alpha/manifest.md', join(dir, 'SKILL.md'));

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({ ok: true, contentEditError: { stage: 'read' } });
    expect(lstatSync(join(home, '.claude/skills/beta/SKILL.md')).isSymbolicLink()).toBe(true);
  });

  test('a rename whose moved skill cannot be read back still moves its records and names the copies it could not re-create', async () => {
    installAlpha('.agents/skills');
    installAlpha('.claude/skills');
    parseFaults.unreadableDir = join(home, '.agents/skills/beta');

    const renamed = await operations().renameSkill('alpha', 'beta', {});

    expect(renamed).toMatchObject({
      ok: true,
      bookkeepingFailures: [{ records: 'editor copies', step: 'create', hosts: ['claude'] }],
    });
    expect(renamed).not.toHaveProperty('contentEditError');
    expect(readFileSync(join(home, '.agents/skills/beta/SKILL.md'), 'utf-8')).toContain(
      'name: beta\n',
    );
    expect(
      lstatSync(join(home, '.claude/skills/alpha'), { throwIfNoEntry: false }),
    ).toBeUndefined();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a rename that cannot re-create an editor copy still renames and reports the copies',
    async () => {
      installAlpha('.agents/skills');
      installAlpha('.claude/skills');
      await recordSkillInstall(home, 'alpha', {
        scope: 'global',
        hosts: ['claude'],
        scripts: false,
        installedAt: '2026-10-28T00:00:00.000Z',
      });
      const readOnly = join(home, '.claude/skills');
      chmodSync(readOnly, 0o555);
      try {
        const renamed = await operations().renameSkill('alpha', 'beta', {});

        expect(renamed).toMatchObject({
          ok: true,
          bookkeepingFailures: [
            { records: 'editor copies', step: 'remove', hosts: ['claude'] },
            { records: 'editor copies', step: 'create', hosts: ['claude'] },
          ],
        });
        expect(readFileSync(join(home, '.agents/skills/beta/SKILL.md'), 'utf-8')).toContain(
          'name: beta\n',
        );
        expect(readInstalledSkills(home).skills).toEqual({});
      } finally {
        chmodSync(readOnly, 0o755);
      }
    },
  );
});

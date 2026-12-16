import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getLocalDir } from './config/paths.ts';
import type { InPlaceSkill } from './in-place-skills.ts';
import {
  clearSkillPlacements,
  forgetAllSkillCopyPlacements,
  isRefusedOpenKnowledgePlacementRoot,
  readSkillPlacements,
  recordedSkillCopies,
  recordSkillPlacement,
  resyncRecordedSkillCopies,
} from './skill-placements.ts';
import {
  readKnownSkillPlacementRoots,
  readSkillPlacementsStore,
  readSkillSourceHostPreferences,
} from './skill-placements-store.ts';

let root: string;
let brainDir: string;
let outsideDir: string;

function writeSkill(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: guarded\ndescription: d\n---\n\n${body}\n`);
  return parseSkillDir(dir)?.contentHash as string;
}

function canonicalSkill(hash: string): InPlaceSkill {
  return {
    name: 'guarded',
    description: 'd',
    dir: '.claude/skills/guarded',
    hosts: ['claude'],
    linkedHosts: [],
    conflictHosts: [],
    copyDirs: [],
    contentHash: hash,
  };
}

function writeLedger(path: string, hash: string): void {
  mkdirSync(getLocalDir(brainDir), { recursive: true });
  writeFileSync(
    join(getLocalDir(brainDir), 'skill-placements.json'),
    JSON.stringify({
      schema: 1,
      skills: { guarded: [{ path, mode: 'copy', hash }] },
    }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ok-placement-safety-'));
  brainDir = join(root, 'project');
  outsideDir = join(root, 'outside');
  mkdirSync(brainDir);
  mkdirSync(outsideDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('placement ledger path safety', () => {
  test('one parser feeds safe placements, roots, and source preferences', () => {
    mkdirSync(getLocalDir(brainDir), { recursive: true });
    writeFileSync(
      join(getLocalDir(brainDir), 'skill-placements.json'),
      JSON.stringify({
        schema: 1,
        skills: {
          guarded: [
            { path: '.tim/skills/guarded', mode: 'copy', hash: 'abc' },
            { path: '../outside/guarded', mode: 'copy', hash: 'def' },
          ],
        },
        roots: ['.custom/skills', '../outside'],
        sources: { guarded: 'claude' },
      }),
    );

    expect(readSkillPlacementsStore(brainDir).skills.guarded).toEqual([
      { path: '.tim/skills/guarded', mode: 'copy', hash: 'abc' },
    ]);
    expect(readKnownSkillPlacementRoots(brainDir)).toEqual(['.custom/skills', '.tim/skills']);
    expect(readSkillSourceHostPreferences(brainDir)).toEqual({ guarded: 'claude' });
  });

  test('a traversal entry cannot refresh or remove a bundle outside the brain', async () => {
    const canonicalHash = writeSkill(join(brainDir, '.claude/skills/guarded'), '# New');
    const outsideSkill = join(outsideDir, 'guarded');
    const outsideHash = writeSkill(outsideSkill, '# Outside');
    writeLedger(relative(brainDir, outsideSkill), outsideHash);

    expect(readSkillPlacements(brainDir)).toEqual({});
    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [canonicalSkill(canonicalHash)]),
    ).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(outsideSkill, 'SKILL.md'), 'utf-8')).toContain('# Outside');
  });

  test('a placement beneath an escaping parent symlink is ignored', async () => {
    const canonicalHash = writeSkill(join(brainDir, '.claude/skills/guarded'), '# New');
    const outsideSkill = join(outsideDir, 'guarded');
    const outsideHash = writeSkill(outsideSkill, '# Outside');
    symlinkSync(outsideDir, join(brainDir, 'linked'), 'dir');
    writeLedger('linked/guarded', outsideHash);

    expect(readSkillPlacements(brainDir)).toEqual({});
    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [canonicalSkill(canonicalHash)]),
    ).toEqual({ refreshed: 0, refused: 0 });
    expect(readFileSync(join(outsideSkill, 'SKILL.md'), 'utf-8')).toContain('# Outside');
  });
});

describe.skipIf(process.platform === 'win32')('recorded copy resync with linked entries', () => {
  async function recordedCopyWithLinkedFolder(target: string, linkName = 'shared') {
    const canonicalDir = join(brainDir, '.agents/skills/guarded');
    const copyDir = join(brainDir, '.codex/skills/guarded');
    const before = writeSkill(canonicalDir, '# One');
    writeSkill(copyDir, '# One');
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: before,
    });
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'notes.txt'), 'linked bytes');
    symlinkSync(target, join(canonicalDir, linkName), 'dir');
    const after = writeSkill(canonicalDir, '# Two');
    return { copyDir, before, skill: { ...canonicalSkill(after), dir: '.agents/skills/guarded' } };
  }

  test.each([
    ['outside the brain', 'shared', () => join(outsideDir, 'shared')],
    ['into its local state', 'shared', () => join(getLocalDir(brainDir), 'shared')],
    [
      'to the config folder it is named for',
      '.openknowledge',
      () => {
        mkdirSync(join(brainDir, '.openknowledge/local'), { recursive: true });
        writeFileSync(join(brainDir, '.openknowledge/local/secret.txt'), 'machine-local bytes');
        return join(brainDir, '.openknowledge');
      },
    ],
    [
      'to a folder that holds a nested repository',
      'shared',
      () => {
        mkdirSync(join(brainDir, 'docs/repo/.git'), { recursive: true });
        writeFileSync(join(brainDir, 'docs/repo/.git/config'), 'repository bytes');
        return join(brainDir, 'docs/repo');
      },
    ],
  ])(
    'a linked folder that resolves %s is not copied and the copy stays as recorded',
    async (_where, linkName, target) => {
      const { copyDir, before, skill } = await recordedCopyWithLinkedFolder(target(), linkName);

      const result = await resyncRecordedSkillCopies(brainDir, brainDir, [skill]);

      expect(existsSync(join(copyDir, linkName))).toBe(false);
      expect(result).toEqual({ refreshed: 0, refused: 1 });
      expect(readFileSync(join(copyDir, 'SKILL.md'), 'utf-8')).toContain('# One');
      expect(readSkillPlacements(brainDir).guarded?.[0]?.hash).toBe(before);
    },
  );

  test('a linked folder that resolves elsewhere in the brain is still copied', async () => {
    const { copyDir, skill } = await recordedCopyWithLinkedFolder(join(brainDir, 'docs', 'shared'));

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill])).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(copyDir, 'shared', 'notes.txt'), 'utf-8')).toBe('linked bytes');
    expect(readFileSync(join(copyDir, 'SKILL.md'), 'utf-8')).toContain('# Two');
  });

  test('the home-folder pass still copies a linked folder from outside it', async () => {
    const { copyDir, skill } = await recordedCopyWithLinkedFolder(join(outsideDir, 'shared'));

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, [skill], 'global')).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(copyDir, 'shared', 'notes.txt'), 'utf-8')).toBe('linked bytes');
  });
});

describe('recorded copy resync', () => {
  test('a forked copy is never spread to the other recorded copies', async () => {
    const hash = writeSkill(join(brainDir, '.agents/skills/guarded'), '# Shared');
    for (const path of ['.cursor/skills/guarded', '.codex/skills/guarded']) {
      writeSkill(join(brainDir, path), '# Shared');
      await recordSkillPlacement(brainDir, 'guarded', { path, mode: 'copy', hash });
    }
    writeSkill(join(brainDir, '.codex/skills/guarded'), '# Fork');

    expect(await resyncRecordedSkillCopies(brainDir, brainDir)).toEqual({
      refreshed: 0,
      refused: 0,
    });
    expect(readFileSync(join(brainDir, '.cursor/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Shared',
    );
  });

  test('a fork held identically in two folders is neither recorded nor overwritten', async () => {
    const canonical = writeSkill(join(brainDir, '.agents/skills/guarded'), '# Shared');
    const forkDirs = ['.codex/skills/guarded', '.opencode/skills/guarded'];
    const fork = forkDirs.map((path) => writeSkill(join(brainDir, path), '# Fork'))[0] as string;
    const skill = (dir: string, copyDirs: string[], hash: string): InPlaceSkill => ({
      ...canonicalSkill(hash),
      dir,
      copyDirs,
    });
    const scan = [
      skill('.agents/skills/guarded', [], canonical),
      skill('.codex/skills/guarded', ['.opencode/skills/guarded'], fork),
    ];

    expect(await resyncRecordedSkillCopies(brainDir, brainDir, scan)).toEqual({
      refreshed: 0,
      refused: 0,
    });
    expect(readSkillPlacements(brainDir).guarded).toBeUndefined();
    for (const path of forkDirs)
      expect(readFileSync(join(brainDir, path, 'SKILL.md'), 'utf-8')).toContain('# Fork');
  });

  test('a copy adopted below the brain is recorded relative to the brain and refreshed', async () => {
    const contentDir = join(brainDir, 'docs');
    const before = writeSkill(join(contentDir, '.agents/skills/guarded'), '# One');
    writeSkill(join(contentDir, '.codex/skills/guarded'), '# One');
    const scan = [
      {
        ...canonicalSkill(before),
        dir: '.agents/skills/guarded',
        copyDirs: ['.codex/skills/guarded'],
      },
    ];
    await resyncRecordedSkillCopies(brainDir, contentDir, scan);
    expect(readSkillPlacements(brainDir).guarded?.map((p) => p.path)).toEqual([
      'docs/.codex/skills/guarded',
    ]);

    const after = writeSkill(join(contentDir, '.agents/skills/guarded'), '# Two');
    expect(
      await resyncRecordedSkillCopies(brainDir, contentDir, [
        { ...canonicalSkill(after), dir: '.agents/skills/guarded', copyDirs: [] },
      ]),
    ).toEqual({ refreshed: 1, refused: 0 });
    expect(readFileSync(join(contentDir, '.codex/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Two',
    );
  });

  test('a refresh leaves the copy equal to a canonical that dropped and restructured files', async () => {
    const canonicalDir = join(brainDir, '.agents/skills/guarded');
    const copyDir = join(brainDir, '.codex/skills/guarded');
    for (const dir of [canonicalDir, copyDir]) {
      writeSkill(dir, '# One');
      mkdirSync(join(dir, 'references'), { recursive: true });
      writeFileSync(join(dir, 'references', 'dropped.md'), 'dropped');
      writeFileSync(join(dir, 'tool'), 'a file');
    }
    const before = parseSkillDir(canonicalDir)?.contentHash as string;
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.codex/skills/guarded',
      mode: 'copy',
      hash: before,
    });
    writeSkill(canonicalDir, '# Two');
    rmSync(join(canonicalDir, 'references', 'dropped.md'));
    writeFileSync(join(canonicalDir, 'references', 'added.md'), 'added');
    rmSync(join(canonicalDir, 'tool'));
    mkdirSync(join(canonicalDir, 'tool', 'nested'), { recursive: true });
    writeFileSync(join(canonicalDir, 'tool', 'nested', 'run.sh'), 'echo run');
    const after = parseSkillDir(canonicalDir)?.contentHash as string;

    expect(
      await resyncRecordedSkillCopies(brainDir, brainDir, [
        { ...canonicalSkill(after), dir: '.agents/skills/guarded', copyDirs: [] },
      ]),
    ).toEqual({ refreshed: 1, refused: 0 });
    expect(parseSkillDir(copyDir)?.contentHash).toBe(after);
    expect(existsSync(join(copyDir, 'references', 'dropped.md'))).toBe(false);
    expect(readFileSync(join(copyDir, 'tool', 'nested', 'run.sh'), 'utf-8')).toBe('echo run');
    expect(readSkillPlacements(brainDir).guarded?.[0]?.hash).toBe(after);
  });

  test('an edit to the skill refreshes untouched copies and leaves a fork', async () => {
    const before = writeSkill(join(brainDir, '.agents/skills/guarded'), '# One');
    for (const path of ['.cursor/skills/guarded', '.codex/skills/guarded']) {
      writeSkill(join(brainDir, path), '# One');
      await recordSkillPlacement(brainDir, 'guarded', { path, mode: 'copy', hash: before });
    }
    writeSkill(join(brainDir, '.codex/skills/guarded'), '# Fork');
    writeSkill(join(brainDir, '.agents/skills/guarded'), '# Two');

    expect(await resyncRecordedSkillCopies(brainDir, brainDir)).toEqual({
      refreshed: 1,
      refused: 0,
    });
    expect(readFileSync(join(brainDir, '.cursor/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Two',
    );
    expect(readFileSync(join(brainDir, '.codex/skills/guarded/SKILL.md'), 'utf-8')).toContain(
      '# Fork',
    );
  });
});

describe('concurrent ledger writes', () => {
  test('every placement recorded in parallel survives', async () => {
    const paths = [
      '.claude/skills/parallel',
      '.cursor/skills/parallel',
      '.github/skills/parallel',
      '.opencode/skills/parallel',
      '.pi/skills/parallel',
      '.codex/skills/parallel',
    ];
    for (const path of paths) writeSkill(join(brainDir, path), 'body');

    await Promise.all(
      paths.map((path) => recordSkillPlacement(brainDir, 'parallel', { path, mode: 'copy' })),
    );

    const recorded = (readSkillPlacements(brainDir).parallel ?? []).map((p) => p.path).sort();
    expect(recorded).toEqual([...paths].sort());
  });
});

describe('recorded copies for the one-time conversion', () => {
  test('lists copies inside the content folder relative to it, and forgetting them keeps every other record', async () => {
    await recordSkillPlacement(brainDir, 'guarded', {
      path: 'notes/.claude/skills/guarded',
      mode: 'copy',
      hash: 'h',
    });
    await recordSkillPlacement(brainDir, 'guarded', {
      path: 'notes/.agents/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'outside', {
      path: '.cursor/skills/outside',
      mode: 'copy',
      hash: 'h',
    });

    expect(recordedSkillCopies(brainDir, join(brainDir, 'notes'))).toEqual([
      { skillName: 'guarded', copyPath: '.claude/skills/guarded' },
    ]);

    await forgetAllSkillCopyPlacements(brainDir);
    expect(readSkillPlacementsStore(brainDir).skills).toEqual({
      guarded: [{ path: 'notes/.agents/skills/guarded', mode: 'link' }],
    });
    expect(recordedSkillCopies(brainDir, brainDir)).toEqual([]);
  });

  test('converting a brain that recorded no copies writes no ledger', async () => {
    await forgetAllSkillCopyPlacements(brainDir);

    expect(existsSync(join(getLocalDir(brainDir), 'skill-placements.json'))).toBe(false);
  });
});

describe('clearSkillPlacements', () => {
  test('drops every record for one skill and leaves the others alone', async () => {
    writeSkill(join(brainDir, '.claude/skills/guarded'), '# A');
    writeSkill(join(brainDir, '.agents/skills/guarded'), '# A');
    writeSkill(join(brainDir, '.claude/skills/other'), '# B');
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.claude/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'guarded', {
      path: '.agents/skills/guarded',
      mode: 'link',
    });
    await recordSkillPlacement(brainDir, 'other', { path: '.claude/skills/other', mode: 'copy' });

    await clearSkillPlacements(brainDir, 'guarded');

    const store = readSkillPlacementsStore(brainDir);
    expect(store.skills.guarded).toBeUndefined();
    expect(store.skills.other).toHaveLength(1);
  });

  test('clearing a skill with no records is a no-op', async () => {
    await expect(clearSkillPlacements(brainDir, 'never-placed')).resolves.toBeUndefined();
  });
});

describe('isRefusedOpenKnowledgePlacementRoot', () => {
  test('refuses roots under either config dir name, in any case', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge/local/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('.OK/skills')).toBe(true);
  });

  test('admits ordinary roots', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('.claude/skills')).toBe(false);
    expect(isRefusedOpenKnowledgePlacementRoot('skills/.ok')).toBe(false);
  });

  test('refuses dot-segment spellings that resolve under either config dir name', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('./.openknowledge')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('./.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('x/../.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('./.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('x/../.ok/local')).toBe(true);
  });

  test('refuses roots that climb out of the base', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('..')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('../skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('skills/../../other')).toBe(true);
  });

  test('refuses drive-prefixed, absolute and home-prefixed roots', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('C:.openknowledge/local')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('c:.ok')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('C:/project/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('/project/.claude/skills')).toBe(true);
    expect(isRefusedOpenKnowledgePlacementRoot('~/skills')).toBe(true);
  });

  test('refuses Windows spellings that name either config dir', () => {
    for (const reserved of ['.openknowledge', '.ok']) {
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}./local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved} /local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}. .`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}::$INDEX_ALLOCATION/local`)).toBe(
        true,
      );
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}:stream`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`${reserved}\\local`)).toBe(true);
      expect(isRefusedOpenKnowledgePlacementRoot(`.\\${reserved}`)).toBe(true);
    }
  });

  test('refuses the NTFS short names of either config dir', () => {
    for (const prefix of ['OPEN-K', 'ok']) {
      for (const suffix of ['~1', '~2', '~3', '~4']) {
        const shortName = `${prefix}${suffix}`;
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName}/local`)).toBe(true);
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName.toLowerCase()}/local`)).toBe(true);
        expect(isRefusedOpenKnowledgePlacementRoot(`${shortName}. ::$INDEX_ALLOCATION`)).toBe(true);
      }
    }
    expect(isRefusedOpenKnowledgePlacementRoot('skills~1/local')).toBe(false);
  });

  test('decides a long run of dots and spaces in linear time', () => {
    const root = `.${' '.repeat(100_000)}x/local`;
    const started = performance.now();
    expect(isRefusedOpenKnowledgePlacementRoot(root)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('admits a dot-segment spelling that resolves to an ordinary root', () => {
    expect(isRefusedOpenKnowledgePlacementRoot('./.claude/skills')).toBe(false);
    expect(isRefusedOpenKnowledgePlacementRoot('.openknowledge/../.claude/skills')).toBe(false);
  });
});

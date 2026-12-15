import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createContentFilter, createContentFilterAsync } from './content-filter.ts';

describe('skill-root admission', () => {
  function withFixture<T>(fn: (contentDir: string) => T): T {
    const brainDir = mkdtempSync(join(tmpdir(), 'ok-skill-roots-'));
    try {
      mkdirSync(join(brainDir, '.github'), { recursive: true });
      writeFileSync(join(brainDir, '.github', 'CI_RUNBOOK.md'), '# Runbook\n');
      return fn(brainDir);
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  }

  test('a non-canonical projection is excluded while the canonical one is admitted', () => {
    withFixture((contentDir) => {
      const filter = createContentFilter({
        projectDir: contentDir,
        contentDir,
        inPlaceSkillDirs: new Set(['.claude/skills/knowledge-base']),
        skillRootPaths: new Set(['.claude/skills', '.github/skills']),
      });
      expect(filter.isExcluded('.claude/skills/knowledge-base/SKILL.md')).toBe(false);
      expect(filter.isExcluded('.github/skills/knowledge-base/SKILL.md')).toBe(true);
    });
  });

  test('a skill canonical in .github is admitted — no root is privileged', () => {
    withFixture((contentDir) => {
      const filter = createContentFilter({
        projectDir: contentDir,
        contentDir,
        inPlaceSkillDirs: new Set(['.github/skills/github-only']),
        skillRootPaths: new Set(['.claude/skills', '.github/skills']),
      });
      expect(filter.isExcluded('.github/skills/github-only/SKILL.md')).toBe(false);
    });
  });

  test('content beside a projection stays indexed — the root path is scoped, not the host dotdir', () => {
    withFixture((contentDir) => {
      const filter = createContentFilter({
        projectDir: contentDir,
        contentDir,
        inPlaceSkillDirs: new Set(['.claude/skills/knowledge-base']),
        skillRootPaths: new Set(['.claude/skills', '.github/skills']),
      });
      expect(filter.isExcluded('.github/CI_RUNBOOK.md')).toBe(false);
    });
  });

  test('feature off (no roots supplied) leaves admission unchanged', () => {
    withFixture((contentDir) => {
      const filter = createContentFilter({ projectDir: contentDir, contentDir });
      expect(filter.isExcluded('.github/CI_RUNBOOK.md')).toBe(false);
    });
  });
});

describe.each([
  ['sync', createContentFilter],
  ['async', createContentFilterAsync],
] as const)('always-skip bound under skill roots (%s factory)', (_name, factory) => {
  const skillRoots = ['.openknowledge/skills/demo', '.claude/skills/demo'];
  const skippedBelow = [
    '.git',
    '.GIT',
    '.Git',
    'node_modules',
    'NODE_MODULES',
    '.openknowledge',
    '.OPEN-KNOWLEDGE',
    '.ok',
    '.OK',
    '.open-knowledge',
    '.claude',
    '.cursor',
    '.codex',
    '.agents',
    '.opencode',
    '.pi',
  ];

  async function build(contentDir: string) {
    return factory({
      projectDir: contentDir,
      contentDir,
      inPlaceSkillDirs: new Set(['.claude/skills/demo']),
    });
  }

  test.each(skillRoots)(
    '%s: skill files are admitted, VCS and package dirs are not',
    async (root) => {
      const contentDir = mkdtempSync(join(tmpdir(), 'ok-skill-bound-'));
      try {
        const filter = await build(contentDir);
        expect(filter.isExcluded(`${root}/SKILL.md`)).toBe(false);
        expect(filter.isDirExcluded(root)).toBe(false);
        expect(filter.isDirExcluded(`${root}/scripts`)).toBe(false);
        expect(filter.isExcluded(`${root}/.DS_Store`)).toBe(true);
        expect(filter.isExcluded(`${root}/.ds_store`)).toBe(true);
        expect(filter.isPathIgnored(`${root}/.DS_Store`)).toBe(true);
        expect(filter.isPathIgnored(`${root}/.ds_store`)).toBe(true);
        for (const dir of skippedBelow) {
          expect(`${dir}=${filter.isExcluded(`${root}/${dir}/config.md`)}`).toBe(`${dir}=true`);
          expect(`${dir}=${filter.isPathIgnored(`${root}/${dir}/config.md`)}`).toBe(`${dir}=true`);
          expect(`${dir}=${filter.isDirExcluded(`${root}/${dir}`)}`).toBe(`${dir}=true`);
          expect(`${dir}=${filter.isDirExcluded(`${root}/${dir}/objects`)}`).toBe(`${dir}=true`);
        }
      } finally {
        rmSync(contentDir, { recursive: true, force: true });
      }
    },
  );

  test('case variants of always-skip dirs are withheld at the content root too', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'ok-skill-bound-'));
    try {
      const filter = await build(contentDir);
      for (const path of ['.GIT/config.md', 'NODE_MODULES/p/README.md', '.CLAUDE/notes.md']) {
        expect(`${path}=${filter.isExcluded(path)}`).toBe(`${path}=true`);
        expect(`${path}=${filter.isPathIgnored(path)}`).toBe(`${path}=true`);
      }
      for (const dir of ['.GIT', 'other/.Git', 'NODE_MODULES']) {
        expect(`${dir}=${filter.isDirExcluded(dir)}`).toBe(`${dir}=true`);
      }
      expect(filter.isExcluded('library/notes.md')).toBe(false);
      expect(filter.isExcluded('Library/notes.md')).toBe(true);
    } finally {
      rmSync(contentDir, { recursive: true, force: true });
    }
  });

  test('.openknowledge artifacts under any case of an always-skip dir are withheld', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'ok-skill-bound-'));
    try {
      const filter = await build(contentDir);
      for (const skip of ['node_modules', 'NODE_MODULES']) {
        const template = `${skip}/p/.openknowledge/templates/x.md`;
        const frontmatter = `${skip}/p/.openknowledge/frontmatter.yml`;
        expect(`${template}=${filter.isExcluded(template)}`).toBe(`${template}=true`);
        expect(`${template}=${filter.isPathIgnored(template)}`).toBe(`${template}=true`);
        expect(`${frontmatter}=${filter.isExcluded(frontmatter)}`).toBe(`${frontmatter}=true`);
        for (const dir of [`${skip}/p/.openknowledge`, `${skip}/p/.openknowledge/templates`]) {
          expect(`${dir}=${filter.isDirExcluded(dir)}`).toBe(`${dir}=true`);
        }
      }
    } finally {
      rmSync(contentDir, { recursive: true, force: true });
    }
  });
});

describe.each([
  ['sync', createContentFilter],
  ['async', createContentFilterAsync],
] as const)('Cloud companion scope (%s)', (_, factory) => {
  test('standard, custom and ordinary folders require a manifest for companion upload', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'ok-companion-scope-'));
    try {
      for (const dir of ['.agents/skills/demo', 'custom/demo', 'docs']) {
        mkdirSync(join(contentDir, dir), { recursive: true });
        writeFileSync(join(contentDir, dir, 'SKILL.md'), '# Instructions');
      }
      const filter = await factory({
        projectDir: contentDir,
        contentDir,
        inPlaceSkillDirs: new Set(['.agents/skills/demo', 'custom/demo']),
        skillRootPaths: new Set(['.agents/skills', 'custom']),
      });
      expect(filter.isSkillFolderFile('.agents/skills/demo/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('.agents/skills/missing/scripts/run.py')).toBe(false);
      expect(filter.isSkillFolderFile('custom/demo/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('docs/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('notes/scripts/run.py')).toBe(false);
      rmSync(join(contentDir, 'docs/SKILL.md'));
      expect(filter.isSkillFolderFile('docs/scripts/run.py')).toBe(false);
      writeFileSync(join(contentDir, 'docs/skill.md'), '# Lowercase');
      expect(filter.isSkillFolderFile('docs/scripts/run.py')).toBe(false);
      expect(filter.isExcluded('custom/demo/SKILL.md')).toBe(false);
      expect(filter.isSkillFolderFile('.agents/skills/demo/SKILL.md')).toBe(false);
      expect(filter.isSkillFolderFile('.agents/skills/demo/skill.md')).toBe(false);
      expect(filter.isSkillFolderFile('.agents/skills/demo/.git/config')).toBe(false);
      expect(filter.isSkillFolderFile('.agents/skills/demo/.env')).toBe(false);
    } finally {
      rmSync(contentDir, { recursive: true, force: true });
    }
  });
  test('direct companion checks enforce skipped ancestors while retaining in-place skill exceptions', async () => {
    const contentDir = mkdtempSync(join(tmpdir(), 'ok-companion-skipped-'));
    const skipped = ['vendor', 'node_modules', 'NODE_MODULES', 'dist', '.git', '.cursor'];
    const roots = [
      'docs',
      '.agents/skills/demo',
      '.openknowledge/skills/legacy',
      ...skipped.flatMap((dir) => [`${dir}/package`, `docs/${dir}/package`]),
      '.agents/skills/demo/node_modules/package',
    ];
    try {
      for (const root of roots) {
        mkdirSync(join(contentDir, root), { recursive: true });
        writeFileSync(join(contentDir, root, 'SKILL.md'), '# Instructions');
      }
      const filter = await factory({
        projectDir: contentDir,
        contentDir,
        inPlaceSkillDirs: new Set(['.agents/skills/demo']),
        skillRootPaths: new Set(['.agents/skills']),
      });
      for (const dir of skipped) {
        expect(filter.isSkillFolderFile(`${dir}/package/scripts/run.py`), dir).toBe(false);
        expect(filter.isSkillFolderFile(`docs/${dir}/package/scripts/run.py`), dir).toBe(false);
      }
      expect(filter.isSkillFolderFile('.agents/skills/demo/node_modules/package/run.py')).toBe(
        false,
      );
      expect(filter.isSkillFolderFile('.agents/skills/demo/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('.agents/skills/demo/dist/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('.openknowledge/skills/legacy/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('docs/scripts/run.py')).toBe(true);
      expect(filter.isSkillFolderFile('docs/.DS_Store')).toBe(false);
    } finally {
      rmSync(contentDir, { recursive: true, force: true });
    }
  });
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'unreadable manifest directories refuse companion admission without throwing',
    async () => {
      const contentDir = mkdtempSync(join(tmpdir(), 'ok-companion-unreadable-'));
      const folder = join(contentDir, 'docs');
      mkdirSync(folder);
      writeFileSync(join(folder, 'SKILL.md'), '# Instructions');
      try {
        const filter = await factory({ projectDir: contentDir, contentDir });
        chmodSync(folder, 0);
        expect(filter.isSkillFolderFile('docs/scripts/run.py')).toBe(false);
      } finally {
        chmodSync(folder, 0o700);
        rmSync(contentDir, { recursive: true, force: true });
      }
    },
  );
});

import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { recordSkillInstall } from './installed-skills-marker.ts';
import { createMachineSkillCatalog } from './machine-skill-catalog.ts';
import { createMachineSkillOperations } from './machine-skill-operations.ts';
import { copyManagedSkillDir, removeManagedSkillCopy } from './managed-skill-copy.ts';
import { readonlySkill, skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { migrateStoreSkillsInPlace } from './skill-migrate.ts';
import { recordSkillPlacement, resyncRecordedSkillCopies } from './skill-placements.ts';
import {
  projectInPlaceSkill,
  projectSkill,
  removeInPlaceSkillCopies,
  reverseProjectSkill,
  skillProjectionRoots,
} from './skill-projection.ts';

afterEach(() => vi.unstubAllEnvs());

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'managed copies with POSIX permissions enforced',
  () => {
    test('removes an in-place projection copied from a read-only source', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      const input = {
        canonicalAbs: source,
        canonicalHash: skillHash(source),
        canonicalRootRel: '.agents/skills',
        name: 'readonly-source',
        cwd: root,
        targets: ['claude'] as const,
      };
      expect(() => accessSync(source, constants.W_OK)).toThrow();
      expect(projectInPlaceSkill({ ...input, mode: 'copy' }).hosts).toEqual(['claude']);
      const copy = join(root, '.claude/skills/readonly-source');
      expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('Original reference.\n');
      expect(statSync(join(copy, 'run.sh')).mode & 0o100).toBe(0o100);
      expect(statSync(source).mode & 0o777).toBe(0o555);
      expect(() => removeInPlaceSkillCopies(input)).not.toThrow();
      expect(existsSync(copy)).toBe(false);
      expect(readFileSync(join(source, 'SKILL.md'), 'utf8')).toContain('name: readonly-source');
      expect(statSync(join(source, 'references')).mode & 0o777).toBe(0o555);
    });

    test('replaces a legacy projection copied from a read-only source', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      projectSkill(source, 'readonly-source', root, ['claude'], 'copy');
      expect(() => projectSkill(source, 'readonly-source', root, ['claude'], 'copy')).not.toThrow();
      expect(() => reverseProjectSkill('readonly-source', root, ['claude'])).not.toThrow();
      expect(existsSync(join(root, '.claude/skills/readonly-source'))).toBe(false);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });

    test('removes an existing read-only projection from an earlier copy', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      const input = {
        canonicalAbs: source,
        canonicalHash: skillHash(source),
        canonicalRootRel: '.agents/skills',
        name: 'readonly-source',
        cwd: root,
        targets: ['claude'] as const,
      };
      projectInPlaceSkill({ ...input, mode: 'copy' });
      const copy = join(root, '.claude/skills/readonly-source');
      chmodSync(copy, 0o555);
      chmodSync(join(copy, 'references'), 0o555);
      expect(() => accessSync(copy, constants.W_OK)).toThrow();
      expect(removeInPlaceSkillCopies(input)).toEqual(['claude']);
      expect(existsSync(copy)).toBe(false);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });

    test('refreshes recorded copies made from a read-only source', async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      projectSkill(source, 'readonly-source', root, ['claude'], 'copy');
      const copy = join(root, '.claude/skills/readonly-source');
      chmodSync(copy, 0o555);
      chmodSync(join(copy, 'references'), 0o555);
      await recordSkillPlacement(root, 'readonly-source', {
        path: '.claude/skills/readonly-source',
        mode: 'copy',
        hash: skillHash(source),
      });
      chmodSync(join(source, 'references/guide.md'), 0o644);
      writeFileSync(join(source, 'references/guide.md'), 'Updated reference.\n');
      chmodSync(join(source, 'references/guide.md'), 0o444);
      await expect(resyncRecordedSkillCopies(root, root)).resolves.toEqual({
        refreshed: 1,
        refused: 0,
      });
      expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('Updated reference.\n');
      expect(statSync(source).mode & 0o777).toBe(0o555);
      expect(() => reverseProjectSkill('readonly-source', root, ['claude'])).not.toThrow();
    });

    test('deletes an existing read-only managed host copy without changing its source', async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      const sourceFiles = ['SKILL.md', 'references/guide.md', 'run.sh'].map((rel) => {
        const path = join(source, rel);
        return { path, bytes: readFileSync(path), mode: statSync(path).mode & 0o777 };
      });
      const catalog = createMachineSkillCatalog(root);
      const operations = createMachineSkillOperations(catalog);
      await catalog.changing(() =>
        projectInPlaceSkill({
          canonicalAbs: source,
          canonicalHash: skillHash(source),
          canonicalRootRel: '.agents/skills',
          name: 'readonly-source',
          cwd: root,
          targets: ['claude'],
          mode: 'copy',
          roots: skillProjectionRoots('global'),
        }),
      );
      await recordSkillInstall(root, 'readonly-source', {
        scope: 'global',
        hosts: ['agents', 'claude'],
        scripts: false,
        installedAt: new Date().toISOString(),
      });
      const copy = join(root, '.claude/skills/readonly-source');
      expect(operations.findDir('readonly-source', 'claude')).toBe(
        '.claude/skills/readonly-source',
      );
      expect(lstatSync(copy).isDirectory()).toBe(true);
      expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('Original reference.\n');
      expect(() => accessSync(dirname(copy), constants.W_OK)).not.toThrow();
      for (const dir of [copy, join(copy, 'references')]) {
        chmodSync(dir, 0o555);
        expect(statSync(dir).mode & 0o777).toBe(0o555);
        expect(() => accessSync(dir, constants.W_OK)).toThrow();
      }

      const deletion = await operations
        .deleteSkill('readonly-source', 'claude')
        .catch((error: unknown) => error);

      expect.soft(existsSync(copy)).toBe(false);
      expect.soft(readdirSync(dirname(copy))).toEqual([]);
      for (const { path, bytes, mode } of sourceFiles) {
        expect.soft(readFileSync(path)).toEqual(bytes);
        expect.soft(statSync(path).mode & 0o777).toBe(mode);
      }
      expect.soft(statSync(source).mode & 0o777).toBe(0o555);
      expect.soft(statSync(join(source, 'references')).mode & 0o777).toBe(0o555);
      expect(deletion).toMatchObject({
        ok: true,
        existed: true,
        path: '.claude/skills/readonly-source',
      });
    });

    test('duplicates and deletes a copy of a read-only source', async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.claude/skills');
      const operations = createMachineSkillOperations(createMachineSkillCatalog(root));
      const result = await operations.duplicateSkill('readonly-source', 'duplicate-copy');
      expect(result).toMatchObject({ ok: true });
      const copy = operations.findDir('duplicate-copy');
      expect(copy).not.toBeNull();
      await expect(operations.deleteSkill('duplicate-copy')).resolves.toMatchObject({ ok: true });
      expect(operations.find('duplicate-copy')).toBeUndefined();
      expect(statSync(source).mode & 0o777).toBe(0o555);
      expect(statSync(join(source, 'SKILL.md')).mode & 0o777).toBe(0o444);
    });

    test('replaces a copy of a read-only bundle with a fresh copy', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, 'bundles', 'write-skill');
      const copy = join(root, '.claude/skills/open-knowledge-write-skill');
      mkdirSync(dirname(copy), { recursive: true });
      copyManagedSkillDir({ source, destination: copy });
      removeManagedSkillCopy(copy);
      expect(existsSync(copy)).toBe(false);
      copyManagedSkillDir({ source, destination: copy });
      expect(existsSync(join(copy, 'SKILL.md'))).toBe(true);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });

    test('preserves a bundled symlink and its read-only target', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, 'bundles', 'write-skill');
      const target = readonlySkill(root, 'external', 'link-target');
      chmodSync(source, 0o755);
      symlinkSync(target, join(source, 'external-link'), 'dir');
      chmodSync(source, 0o555);
      const copy = join(root, '.claude/skills/open-knowledge-write-skill');
      mkdirSync(dirname(copy), { recursive: true });
      copyManagedSkillDir({ source, destination: copy });
      expect(lstatSync(join(copy, 'external-link')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(copy, 'external-link/references/guide.md'), 'utf8')).toBe(
        'Original reference.\n',
      );
      expect(statSync(target).mode & 0o777).toBe(0o555);
      expect(statSync(join(target, 'references')).mode & 0o777).toBe(0o555);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });

    test('removes a read-only copy created by store migration', async () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.openknowledge/skills');
      chmodSync(source, 0o755);
      for (const rel of ['.claude/skills', '.codex/skills']) {
        const hostRoot = join(root, rel);
        mkdirSync(hostRoot, { recursive: true });
        symlinkSync(relative(hostRoot, source), join(hostRoot, 'readonly-source'), 'dir');
      }
      await recordSkillInstall(root, 'readonly-source', {
        hosts: ['claude', 'codex'],
        scope: 'project',
        scripts: true,
        installedAt: '2026-11-16T00:00:00Z',
      });
      const result = await migrateStoreSkillsInPlace({
        projectDir: root,
        skillsRoot: dirname(source),
      });
      expect(result.migrated).toContainEqual({
        name: 'readonly-source',
        to: '.claude/skills/readonly-source',
      });
      const canonical = join(root, '.claude/skills/readonly-source');
      const copy = join(root, '.codex/skills/readonly-source');
      expect(readFileSync(join(copy, 'references/guide.md'), 'utf8')).toBe('Original reference.\n');
      expect(() =>
        removeInPlaceSkillCopies({
          canonicalAbs: canonical,
          canonicalHash: skillHash(canonical),
          name: 'readonly-source',
          cwd: root,
          targets: ['codex'],
        }),
      ).not.toThrow();
      expect(existsSync(copy)).toBe(false);
      expect(statSync(canonical).mode & 0o777).toBe(0o755);
      expect(statSync(join(canonical, 'references')).mode & 0o777).toBe(0o555);
    });

    test('unlinks a successful projection without changing its read-only source', () => {
      const root = skillCopyFixture();
      const source = readonlySkill(root, '.agents/skills');
      projectSkill(source, 'readonly-source', root, ['claude']);
      expect(lstatSync(join(root, '.claude/skills/readonly-source')).isSymbolicLink()).toBe(true);
      expect(reverseProjectSkill('readonly-source', root, ['claude'])).toEqual(['claude']);
      expect(readFileSync(join(source, 'references/guide.md'), 'utf8')).toBe(
        'Original reference.\n',
      );
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });
  },
);

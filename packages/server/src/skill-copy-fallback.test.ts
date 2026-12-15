import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { readonlySkill, skillCopyFixture, skillHash } from './skill-copy-fixture.test-helper.ts';
import { projectInPlaceSkill, removeInPlaceSkillCopies } from './skill-projection.ts';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  symlinkSync: () => {
    throw Object.assign(new Error('Symlink permission denied'), { code: 'EPERM' });
  },
}));

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'managed copies after symlink denial',
  () => {
    test('removes a read-only source copy made by the link fallback', () => {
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
      const projected = projectInPlaceSkill({ ...input, mode: 'link' });
      expect(projected.linkFallbacks).toEqual(['claude']);
      expect(() => removeInPlaceSkillCopies(input)).not.toThrow();
      expect(existsSync(join(root, '.claude/skills/readonly-source'))).toBe(false);
      expect(statSync(source).mode & 0o777).toBe(0o555);
    });
  },
);

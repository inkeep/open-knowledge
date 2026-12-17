import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { skillPreviewFromHash } from '@/lib/doc-hash';
import { useOpenSkill } from './use-open-skill';

const { openTarget, skills } = vi.hoisted(() => ({
  openTarget: vi.fn(),
  skills: { current: [] as SkillsListEntry[] },
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ openTarget }),
}));
vi.mock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'ready', data: skills.current }),
}));

const entry = {
  scope: 'project' as const,
  name: 'hidden',
  path: '.claude/skills/hidden/SKILL.md',
  installed: true,
  hosts: [],
};
afterEach(() => {
  cleanup();
  openTarget.mockClear();
  skills.current = [];
  window.history.replaceState(null, '', window.location.pathname);
});

describe('useOpenSkill symlinked-bundle routing', () => {
  test('a symlinked skill opens its read-only linked preview, not the source doc', () => {
    skills.current = [
      {
        ...entry,
        name: 'adding-env-variables',
        path: '.agents/skills/adding-env-variables/SKILL.md',
        canonicalPath: 'public/agents/plugins/agents/skills/adding-env-variables/SKILL.md',
        absolutePath: '/repo/public/agents/plugins/agents/skills/adding-env-variables/SKILL.md',
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'adding-env-variables');

    expect(openTarget).not.toHaveBeenCalled();
    const hash = decodeURIComponent(window.location.hash);
    expect(hash.startsWith('#/__skill-preview__/linked/')).toBe(true);
    expect(hash).toContain('/repo/public/agents/plugins/agents/skills/adding-env-variables');
    expect(hash).not.toContain('SKILL.md');
  });

  test('an ordinary in-place skill still opens its live doc', () => {
    skills.current = [{ ...entry, absolutePath: '/repo/.claude/skills/hidden/SKILL.md' }];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'hidden');

    expect(openTarget).toHaveBeenCalledWith(
      expect.objectContaining({ documentPath: '.claude/skills/hidden/SKILL.md' }),
      { disposition: 'permanent' },
    );
  });

  test('a managed built-in opens its read-only builtin preview, never the live doc', () => {
    skills.current = [
      {
        ...entry,
        managed: true,
        canonicalPath: 'somewhere/else/SKILL.md',
        absolutePath: '/abs/somewhere/else/SKILL.md',
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'hidden');

    const hash = decodeURIComponent(window.location.hash);
    expect(hash).toContain('/builtin/');
    expect(hash).toContain('/abs/somewhere/else');
    expect(hash).not.toContain('/linked/');
    expect(openTarget).not.toHaveBeenCalled();
  });

  test('a managed built-in installed in a project store opens the builtin preview of that copy', () => {
    skills.current = [
      {
        ...entry,
        name: 'openknowledge',
        path: '.claude/skills/openknowledge/SKILL.md',
        managed: true,
      },
    ];
    const { result } = renderHook(() => useOpenSkill());
    result.current('project', 'openknowledge');

    expect(skillPreviewFromHash(window.location.hash)).toEqual({
      flavor: 'builtin',
      source: '.claude/skills/openknowledge',
      name: 'openknowledge',
      subtitle: '',
      level: 'project',
    });
    expect(openTarget).not.toHaveBeenCalled();
  });
});

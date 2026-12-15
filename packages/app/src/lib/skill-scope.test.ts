import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';
import { skillEntryFor } from './skill-scope';

function entry(scope: 'project' | 'global', path: string): SkillsListEntry {
  return {
    scope,
    name: 'triage',
    path,
    installed: true,
    hosts: [path.startsWith('.claude') ? 'claude' : 'agents'],
  } as SkillsListEntry;
}

describe('skillEntryFor', () => {
  const brain = entry('project', '.agents/skills/triage/SKILL.md');
  const global = entry('global', '.claude/skills/triage/SKILL.md');

  test('the exact scope, name and path match wins', () => {
    expect(skillEntryFor([global, brain], 'project', 'triage', brain.path)).toBe(brain);
  });

  test('a lagging path falls back to the one same-named skill in the requested scope', () => {
    expect(
      skillEntryFor([global, brain], 'project', 'triage', '.claude/skills/triage/SKILL.md'),
    ).toBe(brain);
  });

  test('a same-named skill in the other scope is never returned', () => {
    expect(
      skillEntryFor([global], 'project', 'triage', '.claude/skills/triage/SKILL.md'),
    ).toBeUndefined();
    expect(skillEntryFor([brain], 'global', 'triage')).toBeUndefined();
  });
});

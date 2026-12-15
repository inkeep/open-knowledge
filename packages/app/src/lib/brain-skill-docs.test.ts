import { describe, expect, test } from 'vitest';
import { brainSkillTabParts, tabParts } from '@/editor/editor-tabs';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';

const skillDoc = '.claude/skills/release-notes/SKILL.md';

describe('project skill files', () => {
  test('a skill document labels as the skill in Studio and as the file otherwise', () => {
    expect(parseBrainSkillContentDocName(skillDoc)).toBe('release-notes');
    expect(brainSkillTabParts(skillDoc)?.label).not.toBe('SKILL');
    expect(tabParts(skillDoc, '.md')).toEqual({
      baseName: 'SKILL',
      extension: '.md',
      label: 'SKILL.md',
      prefix: '.claude/skills/release-notes/',
    });
  });
});

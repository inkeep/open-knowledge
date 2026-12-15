import { expect, test } from 'vitest';
import { SkillInlineImportRequestSchema } from './studio-api-contract.ts';

test('inline import refuses two contents for the same normalized bundle path', () => {
  const request = {
    source: 'example',
    scope: 'project',
    skill: 'pdf',
    files: [
      { path: 'SKILL.md', text: 'first' },
      { path: 'references/a.md', text: 'one' },
      { path: 'references/a.md', text: 'two' },
    ],
  };
  expect(SkillInlineImportRequestSchema.safeParse(request).success).toBe(false);
});

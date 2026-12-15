import { expect, test } from 'vitest';
import { caseClashProblem } from './case-clash-refusal.ts';

test('a case-clash refusal says the two names differ only in letter case or Unicode form, makes no claim about any computer, and names the one to rename', () => {
  expect(caseClashProblem('c/Straße.md', 'c/strasse.md').problem).toMatchObject({
    status: 409,
    type: 'urn:openknowledge:error:name-collision',
    title:
      "'c/Straße.md' differs from 'c/strasse.md' only in letter case or Unicode form, so the two can't share a folder. Choose another name, or rename 'c/strasse.md'.",
  });
});

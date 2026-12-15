import { expect, test } from 'vitest';
import { z } from 'zod';
import { validationProblemOptions } from './request-validation.ts';

function problemFor(schema: z.ZodType, input: unknown) {
  const parsed = schema.safeParse(input);
  if (parsed.success) throw new Error('expected the input to be refused');
  return validationProblemOptions(parsed.error);
}

test('names the path of every refused field', () => {
  const problem = problemFor(z.object({ a: z.object({ b: z.string() }), c: z.number() }), {
    a: { b: 1 },
    c: 'x',
  });
  expect(problem.detail).toContain('a.b: ');
  expect(problem.detail).toContain('; c: ');
  expect(problem).not.toHaveProperty('extensions');
});

test('marks a control-character refusal and explains its offsets', () => {
  const refused = z.string().superRefine((_value, context) => {
    context.addIssue({
      code: 'custom',
      message: 'has a control character',
      params: { contentControlAdmission: true },
    });
  });
  const problem = problemFor(z.object({ markdown: refused }), { markdown: 'x' });
  expect(problem.detail).toContain('markdown: has a control character');
  expect(problem.detail).toContain('Offsets count the full submitted field');
  expect(problem.extensions).toEqual({ contentControlAdmission: true });
});

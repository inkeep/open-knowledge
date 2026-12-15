import * as z from 'zod';
import { ERROR_PAGES_URL, PROBLEM_TYPE_PREFIX } from './names.ts';

export const RefusalProblemTypeSchema = z.string().startsWith(PROBLEM_TYPE_PREFIX);

const PROBLEM_TYPE_MEANING = `Identifies the cause of the error. The value starts with \`${PROBLEM_TYPE_PREFIX}\` and ends with a name from the [error list](${ERROR_PAGES_URL}).`;

export function withErrorList(description: string): string {
  return `${description} See the [error list](${ERROR_PAGES_URL}).`;
}

export const ProblemTypeFieldSchema = RefusalProblemTypeSchema.meta({
  description: `${PROBLEM_TYPE_MEANING} Use \`code\` for unknown types.`,
});

export const problemTypeField = {
  type: RefusalProblemTypeSchema.optional().meta({
    description: `${PROBLEM_TYPE_MEANING} Use \`code\` for missing or unknown types.`,
  }),
};

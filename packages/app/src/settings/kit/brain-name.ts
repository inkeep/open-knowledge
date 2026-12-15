import { publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import type { z } from 'zod';
import { operationTextRule } from './operation-rule';

export const BRAIN_NAME_RULE = operationTextRule(publicApiContract.brains.update, 'name');

export const BRAIN_SLUG_RULE = operationTextRule(publicApiContract.brains.update, 'alias');

export const BRAIN_DESCRIPTION_RULE = operationTextRule(
  publicApiContract.brains.update,
  'description',
);

export function brainNameIssue(issue: z.core.$ZodIssue): string {
  if (issue.code !== 'too_big') return t`Enter a brain name.`;
  const maximum = Number(issue.maximum);
  return t`Keep the name to ${maximum} characters or fewer.`;
}

export function descriptionIssue(issue: z.core.$ZodIssue): string {
  if (issue.code !== 'too_big')
    return t`Write the description as plain text on one line, without hidden formatting characters.`;
  const maximum = Number(issue.maximum);
  return t`Keep the description to ${maximum} characters or fewer.`;
}

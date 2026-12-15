import { type PublicApiInputs, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { operationTextRule } from './operation-rule';

export const workspaceNameRule = operationTextRule(publicApiContract.workspaces.update, 'name');
export const brainNameRule = operationTextRule(publicApiContract.brains.update, 'name');
export const accountNameRule = operationTextRule(publicApiContract.me.update, 'name');

export const misspelledField = operationTextRule(
  publicApiContract.workspaces.update,
  // @ts-expect-error -- a field the operation's input does not declare has no rule, so a renamed contract field fails the section's typecheck instead of its module load.
  'nmae',
);

const declaredRoleField = 'role' satisfies keyof PublicApiInputs['workspaces']['members']['update'];

export const roleField = operationTextRule(
  publicApiContract.workspaces.members.update,
  // @ts-expect-error -- a field whose schema is not text has no text rule.
  declaredRoleField,
);

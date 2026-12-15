import { expect, test } from 'vitest';
import { publicApiContract } from '../contract.ts';
import { listPublicApiProcedures } from '../procedures.ts';
import { TOOL_CATALOG, type ToolIdentity, toolOfOperation } from './index.ts';

test('every public operation matches some tool prefix', () => {
  const unmatched = listPublicApiProcedures(publicApiContract)
    .map(({ route }) => route.operationId)
    .filter((operationId) => toolOfOperation(operationId) === undefined);
  expect(unmatched).toEqual([]);
});

test.each([
  ['brains_members_list', 'members'],
  ['brains_get', 'brains'],
  ['brains_comments_messages_create', 'comments'],
  ['brains_documents_access_update', 'share'],
  ['brains_documents_get', 'shared_with_me'],
  ['brains_documents_content_frontmatter_patch', 'properties'],
  ['workspaces_list', 'workspaces'],
  ['workspaces_create', 'workspaces'],
  ['workspaces_billing_checkout_create', 'billing'],
  ['workspaces_trial_update', 'billing'],
  ['me_invitations_list', 'invitations'],
  ['me_get', 'account'],
  ['skillRegistry_list', 'skill_registry'],
])('%s belongs to %s', (operationId, tool) => {
  expect(toolOfOperation(operationId)).toBe(tool);
});

test('a prefix matches whole segments only', () => {
  expect(toolOfOperation('brainsX_get')).toBeUndefined();
  expect(toolOfOperation('me_settingsX_get')).toBe('account');
});

test('tags every public operation with its tool alone', () => {
  const mistagged = listPublicApiProcedures(publicApiContract)
    .filter(({ route }) => route.tags?.join() !== toolOfOperation(route.operationId))
    .map(({ route }) => `${route.operationId}: ${JSON.stringify(route.tags)}`);
  expect(mistagged).toEqual([]);
});

test('groups each tool under the scope of one of its own prefixes', () => {
  const tools: readonly (readonly [string, ToolIdentity])[] = Object.entries(TOOL_CATALOG);
  const misplaced = tools
    .filter(
      ([, { prefixes, referenceGroup }]) =>
        !prefixes.some((prefix) => prefix.split('_')[0] === referenceGroup),
    )
    .map(([tool, { referenceGroup }]) => `${tool}: ${referenceGroup}`);
  expect(misplaced).toEqual([]);
});

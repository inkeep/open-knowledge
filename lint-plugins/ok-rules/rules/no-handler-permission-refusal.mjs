import { docsUrl } from '../docs.mjs';

export const RULE_NAME = 'no-handler-permission-refusal';

const URL = docsUrl(RULE_NAME);

export const PERMISSION_REFUSALS = Object.freeze([
  'organizationPermissionDenied',
  'workspaceRoleRefusal',
  'WorkspaceRoleRefusal',
  'workspaceRuleRefusal',
  'requireOrganizationPermission',
  'requireWorkspaceRole',
  'roleRecheckRefusal',
  'guardWorkspaceAction',
  'requireWorkspaceAction',
  'requireWorkspaceMemberAction',
  'createWorkspaceActionGuard',
  'createWorkspaceMemberGuard',
  'UNLISTED_CALLER',
]);

const REFUSALS = new Set(PERMISSION_REFUSALS);

const MESSAGE = `Permission refusal in a public API handler module: a workspace or invitation route gets its outsider \`404\` and its member \`403\` from the scope guard (control-plane/scope-guard.ts), which reads the scope from the operation's declared permission, so the handler neither checks membership nor refuses with ${PERMISSION_REFUSALS.join(', ')}. Build the handler from the implementer that carries the guard and drop the check; a recheck inside a transaction belongs in the service the handler calls. See ${URL}`;

function refusalNamed(node) {
  if (node?.type === 'Identifier') return REFUSALS.has(node.name) ? node : undefined;
  if (node?.type === 'MemberExpression' && !node.computed)
    return refusalNamed(node.property) ?? refusalNamed(node.object);
  return undefined;
}

export const noHandlerPermissionRefusal = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Public API handler modules leave the outsider 404 and the member 403 to the scope guard derived from each route’s declared permission.',
      url: URL,
    },
  },
  create(context) {
    function check(node) {
      const named = refusalNamed(node.callee);
      if (named !== undefined) context.report({ node: named, message: MESSAGE });
    }
    return {
      CallExpression: check,
      NewExpression: check,
    };
  },
};

import { docsUrl } from '../docs.mjs';

export const RULE_NAME = 'no-workspace-role-parse';

const URL = docsUrl(RULE_NAME);

export const WORKSPACE_ROLE_READERS = Object.freeze([
  'parseWorkspaceRoles',
  'highestWorkspaceRole',
]);

const GUARDED_NAMES = new Set(WORKSPACE_ROLE_READERS);

const MESSAGE = `Workspace role read: decide what the viewer may do from the workspace's \`capabilities\`, with \`can(readWorkspaceCapabilities(entry.capabilities), action)\`, not from a role parsed with ${WORKSPACE_ROLE_READERS.join(', ')}. Only the role label on your own workspace list reads workspace roles, and one site that words a notice from your own role suppresses this rule with its reason. See ${URL}`;

function nameOf(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return undefined;
}

export const noWorkspaceRoleParse = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'App and Desktop code decides what the viewer may do in a workspace from its capability list, so only a label or notice worded from your own workspace role reads one.',
      url: URL,
    },
  },
  create(context) {
    function check(node) {
      if (GUARDED_NAMES.has(nameOf(node))) context.report({ node, message: MESSAGE });
    }
    return {
      ImportSpecifier(node) {
        check(node.imported);
      },
      ExportSpecifier(node) {
        if (node.parent?.source) check(node.local);
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== 'Literal') return;
        check(node.property);
      },
      Property(node) {
        if (node.parent?.type === 'ObjectPattern') check(node.key);
      },
    };
  },
};

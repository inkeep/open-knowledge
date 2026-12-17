import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-direct-capability-read');
const MESSAGE = `Read reply capabilities with can(readWorkspaceCapabilities(reply.capabilities), action), the matching resource reader (readWorkspaceLeaveCapabilities for leave), or whyNot. An action entry is always present, so its truthiness is not permission. See ${URL}`;
const READERS = /^read(?:Workspace|WorkspaceLeave|Brain|Document|Member)?Capabilities$/;
const ACTIONS = new Set([
  'edit',
  'comment',
  'share',
  'createDocuments',
  'upload',
  'delete',
  'rename',
  'manageOwners',
  'changeRole',
  'remove',
  'inviteMembers',
  'createBrains',
  'manageBilling',
  'update',
  'manageMembers',
  'manageCompanyDomains',
  'viewAdmin',
  'leave',
]);

function unwrap(node) {
  return node?.type === 'ChainExpression' ? unwrap(node.expression) : node;
}

function property(node) {
  if (node?.type !== 'MemberExpression') return undefined;
  return node.computed ? node.property.value : node.property.name;
}

export const noDirectCapabilityRead = {
  meta: {
    type: 'problem',
    docs: { description: 'Read public API action capabilities through their readers.', url: URL },
  },
  create(context) {
    const aliases = new Set();
    function isCapabilities(value) {
      const node = unwrap(value);
      if (!node) return false;
      if (property(node) === 'capabilities') return true;
      if (node.type === 'Identifier') return aliases.has(node.name);
      return (
        node.type === 'CallExpression' && READERS.test(node.callee.name ?? property(node.callee))
      );
    }
    return {
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && isCapabilities(node.init)) aliases.add(node.id.name);
        if (node.id.type === 'ObjectPattern') {
          for (const field of node.id.properties) {
            if (
              (field.key?.name ?? field.key?.value) === 'capabilities' &&
              field.value?.type === 'Identifier'
            )
              aliases.add(field.value.name);
          }
        }
      },
      MemberExpression(node) {
        const object = unwrap(node.object);
        const named =
          object.type === 'Identifier' && ['caps', 'capabilities'].includes(object.name);
        if (
          (isCapabilities(object) || named) &&
          (ACTIONS.has(property(node)) || (node.computed && property(node) === undefined))
        )
          context.report({ node, message: MESSAGE });
      },
      Property(node) {
        if (node.parent?.type !== 'ObjectPattern') return;
        const declaration = node.parent.parent;
        if (declaration?.type === 'VariableDeclarator' && isCapabilities(declaration.init))
          context.report({ node, message: MESSAGE });
        if (
          (node.key?.name ?? node.key?.value) === 'capabilities' &&
          node.value?.type === 'ObjectPattern'
        )
          context.report({ node: node.value, message: MESSAGE });
      },
    };
  },
};

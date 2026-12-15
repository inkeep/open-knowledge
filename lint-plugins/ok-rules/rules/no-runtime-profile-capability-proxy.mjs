import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-runtime-profile-capability-proxy');

const RUNTIME_PROFILE_MODULE = /(?:^|\/)runtime-profile(?:\.[cm]?[jt]sx?)?$/;

const RUNTIME_PROFILE_NON_READERS = new Set(['setBrainRuntime']);

function isReaderName(name) {
  return !RUNTIME_PROFILE_NON_READERS.has(name);
}

const PROFILE_LITERALS = new Set(['store-backed']);
const PROFILE_OPERAND_NAME = 'runtimeProfile';
const EQUALITY = new Set(['==', '===', '!=', '!==']);

const REMEDY = `Read what the server advertises instead, through packages/app/src/lib/brain-capabilities.ts: hasLocalFs for local files, hasLinkGraph for the link graph, serverServesSearch for search, serverServesAgentThreads for the in-app agents and their thread socket, and serverServesFolderConfig and serverServesFolderTemplates before reading a folder's config and the template list. Or read the capability store for the feature. A file that still needs the profile (plumbing, a host-kind decision, or a feature whose advertisement another ticket owns) goes on the allowlist in lint-plugins/ok-rules/runtime-profile-capability-allowlist.mjs with a reason naming the ticket. See ${URL}`;

const HOST_KIND = `Whether a window has a brain runtime, like the wire's runtimeProfile, names the kind of window and host, not what the host serves, so branching a feature on it hides the feature on a host that serves it.`;
const READER_MESSAGE = `Runtime profile reader imported outside the allowlist. ${HOST_KIND} ${REMEDY}`;
const COMPARISON_MESSAGE = `Runtime profile compared outside the allowlist. ${HOST_KIND} ${REMEDY}`;

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return undefined;
}

function isRuntimeProfileSource(node) {
  const value = stringValue(node);
  return value !== undefined && RUNTIME_PROFILE_MODULE.test(value.split(/[?#]/, 1)[0]);
}

function importedName(specifier) {
  const imported = specifier.imported ?? specifier.local;
  if (imported?.type === 'Identifier') return imported.name;
  return stringValue(imported);
}

function operandName(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier')
    return node.property.name;
  if (node?.type === 'ChainExpression') return operandName(node.expression);
  return undefined;
}

function isProfileComparison(left, right) {
  const leftValue = stringValue(left);
  const rightValue = stringValue(right);
  if (PROFILE_LITERALS.has(leftValue) || PROFILE_LITERALS.has(rightValue)) return true;
  return (
    (operandName(left) === PROFILE_OPERAND_NAME && rightValue !== undefined) ||
    (operandName(right) === PROFILE_OPERAND_NAME && leftValue !== undefined)
  );
}

export const noRuntimeProfileCapabilityProxy = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'App and Desktop source may not branch on the runtime profile as a stand-in for a capability, outside the allowlist.',
      url: URL,
    },
  },
  create(context) {
    function reportReaderSpecifiers(specifiers) {
      for (const specifier of specifiers) {
        if (
          specifier.type === 'ImportNamespaceSpecifier' ||
          specifier.type === 'ImportDefaultSpecifier' ||
          isReaderName(importedName(specifier))
        ) {
          context.report({ node: specifier, message: READER_MESSAGE });
        }
      }
    }
    return {
      ImportDeclaration(node) {
        if (!isRuntimeProfileSource(node.source)) return;
        reportReaderSpecifiers(node.specifiers ?? []);
      },
      ExportNamedDeclaration(node) {
        if (!node.source || !isRuntimeProfileSource(node.source)) return;
        for (const specifier of node.specifiers ?? []) {
          const local = specifier.local?.type === 'Identifier' ? specifier.local.name : undefined;
          if (isReaderName(local ?? stringValue(specifier.local))) {
            context.report({ node: specifier, message: READER_MESSAGE });
          }
        }
      },
      ExportAllDeclaration(node) {
        if (isRuntimeProfileSource(node.source)) context.report({ node, message: READER_MESSAGE });
      },
      ImportExpression(node) {
        if (isRuntimeProfileSource(node.source)) context.report({ node, message: READER_MESSAGE });
      },
      BinaryExpression(node) {
        if (!EQUALITY.has(node.operator)) return;
        if (isProfileComparison(node.left, node.right))
          context.report({ node, message: COMPARISON_MESSAGE });
      },
      SwitchStatement(node) {
        if (operandName(node.discriminant) === PROFILE_OPERAND_NAME) {
          context.report({ node: node.discriminant, message: COMPARISON_MESSAGE });
          return;
        }
        for (const switchCase of node.cases) {
          if (PROFILE_LITERALS.has(stringValue(switchCase.test)))
            context.report({ node: switchCase, message: COMPARISON_MESSAGE });
        }
      },
    };
  },
};

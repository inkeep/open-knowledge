import { apiCatalog, INTERPOLATION, namesApiPath } from '../api-catalog.mjs';
import { docsUrl } from '../docs.mjs';

export const RULE_NAME = 'no-hand-written-api-path';

const URL = docsUrl(RULE_NAME);

const PUBLIC_MESSAGE = `Hand-written API path: this literal spells the path of an operation in the published API documents, so renaming or moving the route leaves this code compiling while it calls or matches nothing. Reach the operation through its contract: call it with the typed contract client, or read its \`route.path\` or route metadata. See ${URL}`;

const INTERNAL_MESSAGE = `Hand-written internal API path: this literal spells an \`/internal/v1/\` route outside its contract, so nothing ties the call to the operation and its response schema. Take the path and schemas from the operation in the internal API contract. See ${URL}`;

const INTERNAL_PREFIX = '/internal/v1/';

const LEADING_BASE = new RegExp(`^${INTERPOLATION}(?=/)`);

function textOf(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral')
    return node.quasis
      .map((quasi) => quasi.value.cooked ?? quasi.value.raw)
      .join(INTERPOLATION)
      .replace(LEADING_BASE, '');
  return undefined;
}

function namesInternalRoute(text) {
  if (!text.startsWith(INTERNAL_PREFIX)) return false;
  const path = text.split(/[?#]/)[0];
  return path.length > INTERNAL_PREFIX.length && !path.endsWith('/') && !path.includes('*');
}

function isPrefixTest(node) {
  const call = node.parent;
  return (
    call?.type === 'CallExpression' &&
    call.arguments[0] === node &&
    call.callee.type === 'MemberExpression' &&
    !call.callee.computed &&
    call.callee.property.name === 'startsWith'
  );
}

export const noHandWrittenApiPath = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Code outside the API contracts reaches an operation through its contract, never through a hand-typed path.',
      url: URL,
    },
  },
  create(context) {
    const { paths } = apiCatalog();
    function check(node) {
      if (node.parent?.type === 'TSLiteralType' || isPrefixTest(node)) return;
      const text = textOf(node);
      if (text === undefined) return;
      if (namesInternalRoute(text)) context.report({ node, message: INTERNAL_MESSAGE });
      else if (namesApiPath(text, paths)) context.report({ node, message: PUBLIC_MESSAGE });
    }
    return { Literal: check, TemplateLiteral: check };
  },
};

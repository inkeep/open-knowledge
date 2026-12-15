import { docsUrl } from '../docs.mjs';
import { isNoticeTextProperty, noticeToastBindings } from '../toast.mjs';

const URL = docsUrl('no-raw-error-toast');

const MESSAGE = `Raw error text in a toast. An error's \`message\` or string form is untranslatable, often an internal message, and frequently wrong for the user. Map the failure to a reason and write translated copy for it ("Couldn't {verb} {thing}."); put the raw detail behind a Show details disclosure or in Report a bug instead. See ${URL}`;

const ERROR_NAMES = new Set(['err', 'error', 'e', 'ex', 'cause', 'reason']);
const ERROR_SUFFIX = /[a-z0-9_](?:Error|Err)$/;
const WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
]);

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) current = current.expression;
  return current;
}

function isErrorName(name) {
  return ERROR_NAMES.has(name) || ERROR_SUFFIX.test(name);
}

function isErrorValue(node) {
  const value = unwrap(node);
  if (value?.type === 'Identifier') return isErrorName(value.name);
  return (
    value?.type === 'MemberExpression' &&
    !value.computed &&
    value.property?.type === 'Identifier' &&
    isErrorName(value.property.name)
  );
}

function memberName(node) {
  if (node?.type !== 'MemberExpression' || node.computed) return '';
  return node.property?.type === 'Identifier' ? node.property.name : '';
}

function interpolatesRawError(template) {
  return template.expressions.some(isRawErrorText);
}

function isRawErrorText(node) {
  const value = unwrap(node);
  if (!value) return false;
  if (isErrorValue(value)) return true;
  switch (value.type) {
    case 'ConditionalExpression':
      return isRawErrorText(value.consequent) || isRawErrorText(value.alternate);
    case 'LogicalExpression':
      if (value.operator === '&&') return isRawErrorText(value.right);
      return isRawErrorText(value.left) || isRawErrorText(value.right);
    case 'BinaryExpression':
      if (value.operator !== '+') return false;
      return isRawErrorText(value.left) || isRawErrorText(value.right);
    case 'TemplateLiteral':
      return interpolatesRawError(value);
    case 'TaggedTemplateExpression':
      return value.tag?.type === 'Identifier' && value.tag.name === 't'
        ? interpolatesRawError(value.quasi)
        : false;
    case 'MemberExpression':
      return memberName(value) === 'message' && isErrorValue(value.object);
    case 'CallExpression': {
      const callee = value.callee;
      if (callee?.type === 'Identifier' && callee.name === 'errorText') return true;
      if (callee?.type === 'Identifier' && callee.name === 'String') {
        return value.arguments.length === 1 && isErrorValue(value.arguments[0]);
      }
      return (
        memberName(callee) === 'toString' &&
        value.arguments.length === 0 &&
        isErrorValue(callee.object)
      );
    }
    default:
      return false;
  }
}

export const noRawErrorToast = {
  meta: {
    type: 'problem',
    docs: {
      description: "A toast's message and description must not be raw error text.",
      url: URL,
    },
  },
  create(context) {
    let notices;
    return {
      Program(node) {
        notices = noticeToastBindings(node, context.filename);
      },
      Property(node) {
        if (isNoticeTextProperty(node, notices, context.sourceCode) && isRawErrorText(node.value))
          context.report({ node: node.value, message: MESSAGE });
      },
    };
  },
};

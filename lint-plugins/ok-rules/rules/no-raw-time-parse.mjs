import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-raw-time-parse');

const MESSAGE = `Raw time parsing or ordering. API times arrive as RFC 3339 strings; read one with \`toDate\` from \`@/lib/time\`, order and compare with \`compareTimes\`, measure elapsed or remaining time with \`msSince\` and \`msUntil\`, turn one into an RFC 3339 string with \`toIsoString\`, and show one through \`timeAgo\`, \`timeBefore\` or \`absoluteTime\` from \`@/lib/time-display\`. A text comparison of two times orders mixed-precision values wrongly. See ${URL}`;

const API_TIME_FIELDS = new Set([
  'createdAt',
  'updatedAt',
  'publishedAt',
  'unpublishedAt',
  'sharedAt',
  'expiresAt',
  'deletedAt',
  'lastOpenedAt',
  'trialEndsAt',
  'endsAt',
  'cancelAt',
  'dueAt',
  'readOnlyAt',
  'approvedAt',
  'removedAt',
  'occurredAt',
  'contentModifiedAt',
  'sampledAt',
  'retryAt',
  'importedAt',
  'placedAt',
  'serverTime',
  'asOf',
  'iso',
  'timestamp',
  'modified',
  'since',
]);

const ORDERING = new Set(['<', '>', '<=', '>=']);

function propertyName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return undefined;
}

function pathSegment(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression') return propertyName(node);
  if (node.type === 'ChainExpression') return pathSegment(node.expression);
  return undefined;
}

function isTimeNamed(node) {
  const name = pathSegment(node);
  if (typeof name !== 'string') return false;
  return name.endsWith('Iso') || name.endsWith('_at') || API_TIME_FIELDS.has(name);
}

function isStringLiteral(node) {
  return node.type === 'Literal' && typeof node.value === 'string';
}

function isDateLikeTemplate(node) {
  if (node.type !== 'TemplateLiteral') return false;
  if (node.expressions.length === 0) return true;
  return /(?:^|T)\d{4}-\d{2}-\d{2}/.test(node.quasis[0]?.value.cooked ?? '');
}

function isDateCallee(callee) {
  return callee.type === 'Identifier' && callee.name === 'Date';
}

function isDateParse(node) {
  const { callee } = node;
  return (
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'Date' &&
    propertyName(callee) === 'parse'
  );
}

function parsesTimeText(node) {
  const argument = node.arguments[0];
  if (argument === undefined) return false;
  return isStringLiteral(argument) || isDateLikeTemplate(argument) || isTimeNamed(argument);
}

function compareArgument(node) {
  return node.arguments[0];
}

export const noRawTimeParse = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Read, compare and show API times through @/lib/time and @/lib/time-display, never Date.parse, new Date(<string>) or a text ordering of two times.',
      url: URL,
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (isDateParse(node)) {
          context.report({ node, message: MESSAGE });
          return;
        }
        if (
          node.callee.type === 'MemberExpression' &&
          propertyName(node.callee) === 'localeCompare'
        ) {
          const receiver = node.callee.object;
          const other = compareArgument(node);
          if (isTimeNamed(receiver) || (other !== undefined && isTimeNamed(other)))
            context.report({ node, message: MESSAGE });
        }
      },
      NewExpression(node) {
        if (isDateCallee(node.callee) && parsesTimeText(node))
          context.report({ node, message: MESSAGE });
      },
      BinaryExpression(node) {
        if (!ORDERING.has(node.operator)) return;
        if (isTimeNamed(node.left) || isTimeNamed(node.right))
          context.report({ node, message: MESSAGE });
      },
    };
  },
};

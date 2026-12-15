import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-raw-route-hash-access');

const MESSAGE = `Raw route-hash access: on the Cloud web a page's route lives in the path under \`~/\`, not in \`window.location.hash\`, so this read, write, \`hashchange\` listener or navigation to a hash route misses page changes there while desktop tests stay green. Use \`currentRoute\`, \`pushRoute\`, \`replaceRoute\`, \`writeRouteWithoutNavigation\` or \`subscribeRoute\` from \`@/lib/app-route\`, which use the hash on desktop and the path on the Cloud web. See ${URL}`;

const GLOBALS = new Set(['window', 'globalThis', 'self', 'document']);
const LISTENER_METHODS = new Set(['addEventListener', 'removeEventListener']);
const ROUTE_WRITES = new Map([
  [
    'location',
    new Map([
      ['assign', 0],
      ['replace', 0],
    ]),
  ],
  [
    'history',
    new Map([
      ['pushState', 2],
      ['replaceState', 2],
    ]),
  ],
]);
const ROUTE_HELPER = /^hashFrom[A-Z]|^toInternalHashHref$/;

function propertyName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal') return node.property.value;
  return null;
}

function isGlobal(node) {
  return node.type === 'Identifier' && GLOBALS.has(node.name);
}

function isGlobalLocation(node) {
  return (
    node.type === 'MemberExpression' && propertyName(node) === 'location' && isGlobal(node.object)
  );
}

function isHashchangeName(node) {
  if (node === undefined) return false;
  if (node.type === 'Literal') return node.value === 'hashchange';
  return (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis[0]?.value.cooked === 'hashchange'
  );
}

function calleeName(callee) {
  if (callee.type === 'Identifier') return callee.name;
  if (callee.type === 'MemberExpression') return propertyName(callee);
  return null;
}

function isHashchangeListener(node) {
  return LISTENER_METHODS.has(calleeName(node.callee)) && isHashchangeName(node.arguments[0]);
}

function routeWriteArgument(node) {
  const { callee } = node;
  if (callee.type !== 'MemberExpression') return undefined;
  const target = callee.object;
  if (target.type !== 'MemberExpression' || !isGlobal(target.object)) return undefined;
  const index = ROUTE_WRITES.get(propertyName(target))?.get(propertyName(callee));
  return index === undefined ? undefined : node.arguments[index];
}

function startsWithHash(text) {
  return typeof text === 'string' && text.startsWith('#');
}

function isRouteValue(node) {
  if (node === undefined) return false;
  switch (node.type) {
    case 'Literal':
      return startsWithHash(node.value);
    case 'TemplateLiteral':
      return startsWithHash(node.quasis[0]?.value.cooked);
    case 'Identifier':
      return node.name === 'hash';
    case 'MemberExpression':
      return propertyName(node) === 'hash';
    case 'CallExpression':
      return ROUTE_HELPER.test(calleeName(node.callee) ?? '');
    case 'ChainExpression':
      return isRouteValue(node.expression);
    case 'LogicalExpression':
      return isRouteValue(node.left) || isRouteValue(node.right);
    case 'ConditionalExpression':
      return isRouteValue(node.consequent) || isRouteValue(node.alternate);
    default:
      return false;
  }
}

export const noRawRouteHashAccess = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Read, write and follow the app route through @/lib/app-route, never through window.location.hash, a hashchange listener, or a location.assign or history.pushState to a hash route.',
      url: URL,
    },
  },
  create(context) {
    return {
      MemberExpression(node) {
        const name = propertyName(node);
        if (name === 'hash' && isGlobalLocation(node.object)) {
          context.report({ node, message: MESSAGE });
        } else if (name === 'onhashchange' && isGlobal(node.object)) {
          context.report({ node, message: MESSAGE });
        }
      },
      CallExpression(node) {
        if (isHashchangeListener(node) || isRouteValue(routeWriteArgument(node))) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
};

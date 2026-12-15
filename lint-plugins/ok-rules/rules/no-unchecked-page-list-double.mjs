import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-unchecked-page-list-double');

const PAGE_LIST_HOOKS = ['usePageList', 'useOptionalPageList'];
const HOOKS = new Set(PAGE_LIST_HOOKS);
const VITEST_OBJECTS = new Set(['vi', 'vitest']);
const MOCK_METHODS = new Set(['mock', 'doMock']);
const PAGE_LIST_MODULE = /(?:^|\/)PageListContext(?:\.tsx?)?$/;
const PIN = 'expectPageListDoublesToConform';

function message(unpinned) {
  return `This PageListContext mock doubles ${unpinned.join(' and ')} without a conformance pin, so nothing checks the double against the page-list contract. To fix it, build the double with pageListDouble and name each doubled hook in expectPageListDoublesToConform(...). See ${URL}`;
}

function stringValue(node) {
  return node?.type === 'Literal' && typeof node.value === 'string' ? node.value : undefined;
}

function mockedModule(argument) {
  return stringValue(argument?.type === 'ImportExpression' ? argument.source : argument);
}

function isPageListMock(node) {
  const { callee } = node;
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    VITEST_OBJECTS.has(callee.object.name) &&
    callee.property.type === 'Identifier' &&
    MOCK_METHODS.has(callee.property.name) &&
    PAGE_LIST_MODULE.test(mockedModule(node.arguments[0]) ?? '')
  );
}

function isInlineFactory(node) {
  return node?.type === 'ArrowFunctionExpression' || node?.type === 'FunctionExpression';
}

function keyName(property) {
  if (property.key.type === 'Identifier' && !property.computed) return property.key.name;
  return stringValue(property.key);
}

export const noUncheckedPageListDouble = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'A dom test that doubles a page-list hook names it in expectPageListDoublesToConform(...).',
      url: URL,
    },
  },
  create(context) {
    const mocks = [];
    const doubledByFactory = new Map();
    const pinned = new Set();
    return {
      CallExpression(node) {
        if (node.callee.type === 'Identifier' && node.callee.name === PIN) {
          for (const argument of node.arguments) {
            const hook = stringValue(argument);
            if (hook !== undefined) pinned.add(hook);
          }
          return;
        }
        if (!isPageListMock(node)) return;
        const factory = node.arguments[1];
        const doubled = new Set(isInlineFactory(factory) ? [] : PAGE_LIST_HOOKS);
        if (isInlineFactory(factory)) doubledByFactory.set(factory, doubled);
        mocks.push({ node, doubled });
      },
      Property(node) {
        const name = keyName(node);
        if (!HOOKS.has(name)) return;
        for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
          const doubled = doubledByFactory.get(ancestor);
          if (doubled) {
            doubled.add(name);
            return;
          }
        }
      },
      'Program:exit'() {
        for (const { node, doubled } of mocks) {
          const unpinned = PAGE_LIST_HOOKS.filter((hook) => doubled.has(hook) && !pinned.has(hook));
          if (unpinned.length > 0) context.report({ node, message: message(unpinned) });
        }
      },
    };
  },
};

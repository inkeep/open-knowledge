import {
  FUNCTION_TYPES,
  resolveVariable,
  returnedExpressions,
  sameFileFunction,
} from './binding.mjs';
import { attributeName, elementName } from './jsx.mjs';

const LINGUI_TAGS = new Set(['t', 'msg']);
const BRANCHING_CALLS = new Map([
  ['plural', 'plural'],
  ['selectOrdinal', 'selectordinal'],
  ['select', 'select'],
]);
const BRANCHING_ELEMENTS = new Map([
  ['Plural', 'plural'],
  ['SelectOrdinal', 'selectordinal'],
]);
const NO_MESSAGES = [];

export function jsxText(value) {
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  lines.forEach((line, index) => {
    if (/[^ \t]/.test(line)) lastNonEmpty = index;
  });
  let text = '';
  lines.forEach((raw, index) => {
    let line = raw.replace(/\t/g, ' ');
    if (index !== 0) line = line.replace(/^ +/, '');
    if (index !== lines.length - 1) line = line.replace(/ +$/, '');
    if (line === '') return;
    text += index === lastNonEmpty ? line : `${line} `;
  });
  return text;
}

function propertyName(key) {
  if (key?.type === 'Identifier') return key.name;
  if (key?.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function objectProperty(object, name) {
  if (object?.type !== 'ObjectExpression') return null;
  const found = object.properties.find(
    (property) => property.type === 'Property' && propertyName(property.key) === name,
  );
  return found?.value ?? null;
}

function isTranslateAlias(identifier, context) {
  const variable = resolveVariable(context.sourceCode, identifier);
  if (variable?.defs.length !== 1) return false;
  const property = variable.defs[0].name.parent;
  return (
    property?.type === 'Property' &&
    property.parent?.type === 'ObjectPattern' &&
    propertyName(property.key) === 't'
  );
}

function isLinguiCallee(callee, context) {
  if (callee?.type !== 'Identifier') return false;
  return LINGUI_TAGS.has(callee.name) || isTranslateAlias(callee, context);
}

function singleText(node, context, seen) {
  const found = messagesOf(node, context, seen);
  return found.length === 1 ? found[0].text : null;
}

function branchingBlock(format, other, index) {
  return `{${index}, ${format}, other {${other}}}`;
}

function branchingCallText(call, index, context, seen) {
  const format = call.callee?.type === 'Identifier' ? BRANCHING_CALLS.get(call.callee.name) : null;
  if (!format) return null;
  const other = singleText(objectProperty(call.arguments[1], 'other'), context, seen);
  return other === null ? null : branchingBlock(format, other, index);
}

function branchingElementText(element, context, seen) {
  const format = BRANCHING_ELEMENTS.get(elementName(element.openingElement));
  if (!format) return null;
  const other = element.openingElement.attributes.find(
    (attribute) => attribute.type === 'JSXAttribute' && attributeName(attribute) === 'other',
  );
  const text = other?.value ? singleText(other.value, context, seen) : null;
  return text === null ? null : branchingBlock(format, text, 0);
}

function templateText(quasi, context, seen) {
  let text = '';
  quasi.quasis.forEach((element, index) => {
    text += element.value.cooked ?? element.value.raw;
    const expression = quasi.expressions[index];
    if (expression === undefined) return;
    text +=
      (expression.type === 'CallExpression' &&
        branchingCallText(expression, index, context, seen)) ||
      `{${index}}`;
  });
  return text;
}

function reportedAt(node, found) {
  return found.map((message) => (message.pinned ? message : { node, text: message.text }));
}

function followedCallMessages(call, context, seen) {
  if ([...seen].some((node) => FUNCTION_TYPES.has(node.type))) return NO_MESSAGES;
  const fn = sameFileFunction(call.callee, context);
  if (fn === null) return NO_MESSAGES;
  const inside = new Set(seen).add(fn);
  return returnedExpressions(fn, context.sourceCode.visitorKeys)
    .flatMap((returned) => messagesOf(returned, context, inside))
    .map((message) => ({ ...message, pinned: true }));
}

function callMessages(call, context, seen) {
  const branching = branchingCallText(call, 0, context, seen);
  if (branching !== null) return [{ node: call, text: branching }];
  if (!isLinguiCallee(call.callee, context)) return followedCallMessages(call, context, seen);
  const [argument] = call.arguments;
  const message = objectProperty(argument, 'message');
  return reportedAt(call, messagesOf(message ?? argument, context, seen));
}

function identifierMessages(identifier, context, seen) {
  const variable = resolveVariable(context.sourceCode, identifier);
  if (variable?.defs.length !== 1) return NO_MESSAGES;
  const [definition] = variable.defs;
  const declarator = definition.node;
  if (
    definition.type !== 'Variable' ||
    definition.parent?.kind !== 'const' ||
    declarator.id?.type !== 'Identifier' ||
    !declarator.init ||
    seen.has(declarator)
  ) {
    return NO_MESSAGES;
  }
  return reportedAt(
    identifier,
    messagesOf(declarator.init, context, new Set(seen).add(declarator)),
  );
}

function isBlank(child) {
  if (child.type === 'JSXText') return jsxText(child.value) === '';
  return child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression';
}

export function meaningfulChildren(children) {
  return children.filter((child) => !isBlank(child));
}

function literalText(expression) {
  if (expression.type === 'Literal' && typeof expression.value === 'string') {
    return expression.value;
  }
  if (expression.type === 'TemplateLiteral' && expression.expressions.length === 0) {
    return expression.quasis[0].value.cooked ?? expression.quasis[0].value.raw;
  }
  return null;
}

function childText(child, inTrans, context, seen) {
  switch (child.type) {
    case 'JSXText':
      return jsxText(child.value);
    case 'JSXElement':
      return (
        branchingElementText(child, context, seen) ??
        collapse(
          child.children,
          inTrans || elementName(child.openingElement) === 'Trans',
          context,
          seen,
        )
      );
    case 'JSXFragment':
      return collapse(child.children, inTrans, context, seen);
    case 'JSXExpressionContainer':
      return expressionText(child.expression, inTrans, context, seen);
    default:
      return '';
  }
}

function collapse(children, inTrans, context, seen) {
  return children
    .map((child) => {
      const text = childText(child, inTrans, context, seen);
      return inTrans || child.type === 'JSXText' ? text : ` ${text} `;
    })
    .join('');
}

function expressionText(expression, inTrans, context, seen) {
  if (expression.type === 'JSXEmptyExpression') return '';
  const literal = literalText(expression);
  if (literal !== null) return literal;
  if (expression.type === 'JSXElement' || expression.type === 'JSXFragment') {
    return collapse([expression], inTrans, context, seen);
  }
  if (expression.type === 'CallExpression') {
    const branching = branchingCallText(expression, 0, context, seen);
    if (branching !== null) return branching;
  }
  if (!inTrans) {
    const single = singleText(expression, context, seen);
    if (single !== null) return single;
  }
  return '{0}';
}

export function childMessages(child, context, seen = new Set()) {
  if (child.type === 'JSXText') {
    const text = jsxText(child.value);
    return text === '' ? NO_MESSAGES : [{ node: child, text }];
  }
  return messagesOf(child, context, seen);
}

export function childrenMessages(children, context, seen = new Set()) {
  const meaningful = meaningfulChildren(children);
  if (meaningful.length === 0) return NO_MESSAGES;
  if (meaningful.length === 1) return childMessages(meaningful[0], context, seen);
  return [{ node: meaningful[0], text: collapse(children, false, context, seen) }];
}

function elementMessages(element, context, seen) {
  const branching = branchingElementText(element, context, seen);
  if (branching !== null) return [{ node: element, text: branching }];
  if (elementName(element.openingElement) === 'Trans') {
    return [{ node: element, text: collapse(element.children, true, context, seen) }];
  }
  return childrenMessages(element.children, context, seen);
}

export function messagesOf(node, context, seen = new Set()) {
  switch (node?.type) {
    case 'Literal':
      return typeof node.value === 'string' ? [{ node, text: node.value }] : NO_MESSAGES;
    case 'TemplateLiteral':
      return [{ node, text: templateText(node, context, seen) }];
    case 'TaggedTemplateExpression':
      return isLinguiCallee(node.tag, context)
        ? [{ node, text: templateText(node.quasi, context, seen) }]
        : NO_MESSAGES;
    case 'CallExpression':
      return callMessages(node, context, seen);
    case 'JSXExpressionContainer':
      return messagesOf(node.expression, context, seen);
    case 'JSXElement':
      return elementMessages(node, context, seen);
    case 'JSXFragment':
      return childrenMessages(node.children, context, seen);
    case 'ConditionalExpression':
      return [
        ...messagesOf(node.consequent, context, seen),
        ...messagesOf(node.alternate, context, seen),
      ];
    case 'LogicalExpression':
      return node.operator === '&&'
        ? messagesOf(node.right, context, seen)
        : [...messagesOf(node.left, context, seen), ...messagesOf(node.right, context, seen)];
    case 'Identifier':
      return identifierMessages(node, context, seen);
    default:
      return NO_MESSAGES;
  }
}

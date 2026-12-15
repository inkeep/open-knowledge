import { returnedExpressions, sameFileFunction } from '../binding.mjs';
import {
  BESIDE_PRIMARY_FIX,
  isButton,
  isPrimaryButton,
  MONOSPACE_VARIANTS,
  variantOf,
} from '../button.mjs';
import { meaningfulChildren } from '../copy-text.mjs';
import { docsUrl } from '../docs.mjs';
import { elementName } from '../jsx.mjs';
import { staticProp } from '../jsx-props.mjs';

const URL = docsUrl('primary-sibling-variant');

const MESSAGE = `A text button beside a primary button has a regular-type variant. Give it ${BESIDE_PRIMARY_FIX}. See ${URL}`;

const TYPE_SETTING_FOOTERS = new Set(['DialogFooter', 'AlertDialogFooter']);

const REGULAR_TYPE_CLASSES = new Set(['normal-case', 'font-sans']);

function setsRegularType(element) {
  const className = staticProp(element.openingElement, 'className');
  return className?.split(/\s+/).some((name) => REGULAR_TYPE_CLASSES.has(name)) === true;
}

function isIconOnly(element) {
  if (staticProp(element.openingElement, 'size')?.startsWith('icon')) return true;
  return meaningfulChildren(element.children).every(
    (child) => child.type === 'JSXElement' && elementName(child.openingElement).endsWith('Icon'),
  );
}

function componentFunction(element, context) {
  const name = element.openingElement.name;
  if (name?.type !== 'JSXIdentifier' || !/^[A-Z]/.test(name.name)) return null;
  return sameFileFunction(name, context);
}

function elementMembers(element, branches, context, followed) {
  if (isButton(element)) return [{ element, branches }];
  if (followed) return [];
  const fn = componentFunction(element, context);
  if (fn === null) return [];
  return returnedExpressions(fn, context.sourceCode.visitorKeys).flatMap((returned, index) =>
    expressionMembers(returned, [...branches, [fn, index]], context, true),
  );
}

function expressionMembers(expression, branches, context, followed) {
  switch (expression.type) {
    case 'JSXElement':
      return elementMembers(expression, branches, context, followed);
    case 'JSXFragment':
      return expression.children.flatMap((child) =>
        childMembers(child, branches, context, followed),
      );
    case 'LogicalExpression':
      return expression.operator === '&&'
        ? expressionMembers(expression.right, branches, context, followed)
        : [];
    case 'ConditionalExpression':
      return [
        ...expressionMembers(
          expression.consequent,
          [...branches, [expression, 0]],
          context,
          followed,
        ),
        ...expressionMembers(
          expression.alternate,
          [...branches, [expression, 1]],
          context,
          followed,
        ),
      ];
    default:
      return [];
  }
}

function childMembers(child, branches, context, followed) {
  if (child.type === 'JSXExpressionContainer') {
    return expressionMembers(child.expression, branches, context, followed);
  }
  return expressionMembers(child, branches, context, followed);
}

function renderTogether(a, b) {
  return !a.branches.some(([node, branch]) =>
    b.branches.some(([other, otherBranch]) => node === other && branch !== otherBranch),
  );
}

function hasRegularType(element) {
  const variant = variantOf(element.openingElement);
  return variant.known && !MONOSPACE_VARIANTS.has(variant.value) && !isIconOnly(element);
}

function insideTypeSettingFooter(node) {
  for (let current = node; current; current = current.parent) {
    if (
      current.type === 'JSXElement' &&
      TYPE_SETTING_FOOTERS.has(elementName(current.openingElement))
    ) {
      return true;
    }
  }
  return false;
}

export const primarySiblingVariant = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'A text button beside a primary button uses outline-mono, ghost-mono or destructive.',
      url: URL,
    },
  },
  create(context) {
    const reported = new WeakSet();
    const checkRow = (children) => {
      const row = children.flatMap((child) => childMembers(child, [], context, false));
      const primaries = row.filter(
        (member) => isPrimaryButton(member.element) && !setsRegularType(member.element),
      );
      if (primaries.length === 0) return;
      for (const member of row) {
        if (reported.has(member.element) || !hasRegularType(member.element)) continue;
        if (!primaries.some((primary) => renderTogether(primary, member))) continue;
        reported.add(member.element);
        context.report({ node: member.element.openingElement, message: MESSAGE });
      }
    };
    return {
      JSXElement(node) {
        if (insideTypeSettingFooter(node)) return;
        checkRow(node.children);
      },
      JSXFragment(node) {
        if (insideTypeSettingFooter(node)) return;
        checkRow(node.children);
      },
    };
  },
};

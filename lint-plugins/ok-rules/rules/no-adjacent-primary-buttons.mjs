import { BESIDE_PRIMARY_FIX, isPrimaryButton } from '../button.mjs';
import { jsxText } from '../copy-text.mjs';
import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-adjacent-primary-buttons');

const MESSAGE = `Two primary buttons sit next to each other. Keep one primary action and give the other ${BESIDE_PRIMARY_FIX}. See ${URL}`;

function isSkipped(child) {
  if (child.type === 'JSXText') return jsxText(child.value).trim() === '';
  return child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression';
}

function checkChildren(children, context) {
  let previousPrimary = false;
  for (const child of children) {
    if (isSkipped(child)) continue;
    const primary = isPrimaryButton(child);
    if (primary && previousPrimary) context.report({ node: child, message: MESSAGE });
    previousPrimary = primary;
  }
}

export const noAdjacentPrimaryButtons = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Two primary buttons must never sit next to each other.',
      url: URL,
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        checkChildren(node.children, context);
      },
      JSXFragment(node) {
        checkChildren(node.children, context);
      },
    };
  },
};

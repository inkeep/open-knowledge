import { isButton, variantOf } from '../button.mjs';
import { childMessages, meaningfulChildren, messagesOf } from '../copy-text.mjs';
import { docsUrl } from '../docs.mjs';
import { elementName } from '../jsx.mjs';
import { findAttribute, hasSpread } from '../jsx-props.mjs';

const URL = docsUrl('destructive-action-variant');

const DESTRUCTIVE_LABEL = /^\s*(?:delete|remove|revoke)\b/i;

const BUTTON_MESSAGE = `Destructive action without the destructive variant: its label starts with Delete, Remove or Revoke. Set variant="destructive" on it. See ${URL}`;
const CONFIRMATION_MESSAGE = `Destructive confirmation without the destructive flag: its action starts with Delete, Remove or Revoke. Set the destructive prop on it. See ${URL}`;

const CONFIRMATIONS = new Set(['ConfirmationDialog', 'ConfirmationDialogContent']);

function isDestructiveCopy(messages) {
  return messages.some(({ text }) => DESTRUCTIVE_LABEL.test(text));
}

function visibleLabel(element, context) {
  for (const child of meaningfulChildren(element.children)) {
    const messages = childMessages(child, context);
    if (messages.length > 0) return messages;
  }
  return [];
}

function propMessages(openingElement, name, context) {
  const attribute = findAttribute(openingElement, name);
  return attribute?.value ? messagesOf(attribute.value, context) : [];
}

function lacksDestructiveVariant(openingElement) {
  const variant = variantOf(openingElement);
  return variant.known && variant.value !== 'destructive';
}

function lacksDestructiveFlag(openingElement) {
  const attribute = findAttribute(openingElement, 'destructive');
  if (attribute === null) return !hasSpread(openingElement);
  if (attribute.value === null) return false;
  const expression =
    attribute.value.type === 'JSXExpressionContainer' && attribute.value.expression;
  return expression?.type === 'Literal' && expression.value === false;
}

export const destructiveActionVariant = {
  meta: {
    type: 'problem',
    docs: {
      description: 'A destructive action uses the destructive variant of the button.',
      url: URL,
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        const name = elementName(opening);
        if (isButton(node)) {
          if (isDestructiveCopy(visibleLabel(node, context)) && lacksDestructiveVariant(opening)) {
            context.report({ node: opening, message: BUTTON_MESSAGE });
          }
          return;
        }
        if (name === 'ConfirmationAction') {
          const label = propMessages(opening, 'label', context);
          if (isDestructiveCopy(label) && lacksDestructiveVariant(opening)) {
            context.report({ node: opening, message: BUTTON_MESSAGE });
          }
          return;
        }
        if (!CONFIRMATIONS.has(name)) return;
        const action = propMessages(opening, 'action', context);
        if (isDestructiveCopy(action) && lacksDestructiveFlag(opening)) {
          context.report({ node: opening, message: CONFIRMATION_MESSAGE });
        }
      },
    };
  },
};

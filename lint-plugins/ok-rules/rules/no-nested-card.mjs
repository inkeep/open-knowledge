import { docsUrl } from '../docs.mjs';
import { elementName } from '../jsx.mjs';
import { staticProp } from '../jsx-props.mjs';

const URL = docsUrl('no-nested-card');

const MESSAGE = `Card nested inside a card. Flatten it: put the content straight into the outer card, divided by a border if it needs grouping, or move it out beside the outer card. See ${URL}`;

const CARD_COMPONENTS = new Set([
  'Card',
  'SettingsActionGroup',
  'SettingsCard',
  'SettingsTable',
  'SettingsMembersTable',
]);

const CARD_RADII = new Set(['rounded-lg', 'rounded-xl', 'rounded-2xl']);

const PORTALED_CONTENT = new Set([
  'DialogContent',
  'AlertDialogContent',
  'PopoverContent',
  'DropdownMenuContent',
  'SheetContent',
  'SelectContent',
  'TooltipContent',
]);

function isIntrinsic(name) {
  return /^[a-z]/.test(name);
}

function isCard(element) {
  const name = elementName(element.openingElement);
  if (CARD_COMPONENTS.has(name)) return true;
  if (!isIntrinsic(name)) return false;
  const tokens = (staticProp(element.openingElement, 'className') ?? '').split(/\s+/);
  return tokens.includes('border') && tokens.some((token) => CARD_RADII.has(token));
}

function hasCardAncestor(element) {
  for (let node = element.parent; node; node = node.parent) {
    if (node.type !== 'JSXElement') continue;
    if (PORTALED_CONTENT.has(elementName(node.openingElement))) return false;
    if (isCard(node)) return true;
  }
  return false;
}

export const noNestedCard = {
  meta: {
    type: 'problem',
    docs: {
      description: 'A card must never be nested inside another card.',
      url: URL,
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        if (isCard(node) && hasCardAncestor(node)) {
          context.report({ node: node.openingElement, message: MESSAGE });
        }
      },
    };
  },
};

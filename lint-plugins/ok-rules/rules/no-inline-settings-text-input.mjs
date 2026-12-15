import { docsUrl } from '../docs.mjs';
import { elementName } from '../jsx.mjs';
import { staticProp } from '../jsx-props.mjs';

const URL = docsUrl('no-inline-settings-text-input');

const MESSAGE = `Text input inline in a settings row. Show the value in the row and edit it in a dialog with Save and Cancel: use SettingsTextEditRow. See ${URL}`;

const TEXT_INPUTS = new Set([
  'Input',
  'Textarea',
  'FieldControl',
  'InputGroupInput',
  'InputGroupTextarea',
]);

const NON_TEXT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

const SETTINGS_ROWS = new Set(['SettingsActionRow', 'SettingsActionGroup']);
const DIALOG_BOUNDARIES = new Set(['Dialog', 'DialogContent', 'AlertDialog', 'AlertDialogContent']);

function isTextInput(element) {
  if (!TEXT_INPUTS.has(elementName(element.openingElement))) return false;
  return !NON_TEXT_TYPES.has(staticProp(element.openingElement, 'type'));
}

function inSettingsRow(element) {
  for (let node = element.parent; node; node = node.parent) {
    if (node.type !== 'JSXElement') continue;
    const name = elementName(node.openingElement);
    if (DIALOG_BOUNDARIES.has(name)) return false;
    if (SETTINGS_ROWS.has(name)) return true;
  }
  return false;
}

export const noInlineSettingsTextInput = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'A settings text value is edited in a dialog opened from its row, not in an input inside the row.',
      url: URL,
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        if (isTextInput(node) && inSettingsRow(node)) {
          context.report({ node: node.openingElement, message: MESSAGE });
        }
      },
    };
  },
};

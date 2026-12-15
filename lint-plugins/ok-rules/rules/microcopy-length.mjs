import { FIELD_DESCRIPTION_WORDS, measureMessage, TOOLTIP_SENTENCES } from '../copy-measure.mjs';
import { childrenMessages, messagesOf } from '../copy-text.mjs';
import { docsUrl } from '../docs.mjs';
import { attributeName, elementName } from '../jsx.mjs';

const URL = docsUrl('microcopy-length');

const FIELD_DESCRIPTION_ELEMENTS = new Set(['FieldDescription', 'SettingsRowDescription']);

const FIELD_DESCRIPTION_PROPS = new Map([
  ['SettingsRowLabel', ['description']],
  ['SettingsReadOnlyRow', ['description']],
  ['SettingsViewOnlyRow', ['description']],
  ['SettingsFieldRow', ['description']],
  ['SettingsChoiceField', ['description']],
  ['SettingsSwitchRow', ['description']],
  ['SettingsSelectRow', ['description']],
  ['SettingsTextEditRow', ['description', 'fieldDescription']],
  ['SettingsMeterRow', ['description']],
]);

function tooManyWords(words) {
  return `Field description runs ${words} words; helper text is a phrase of at most ${FIELD_DESCRIPTION_WORDS}. Shorten it to ${FIELD_DESCRIPTION_WORDS} words or fewer, drop it when the label is enough, or move the detail to a tooltip. See ${URL}`;
}

const CLOSING_PERIOD = `Field description ends with a period; helper text is a phrase, not a sentence. Drop the closing period. See ${URL}`;

function tooManySentences(sentences) {
  return `Tooltip runs ${sentences} sentences; a tooltip holds at most ${TOOLTIP_SENTENCES}. Cut it to ${TOOLTIP_SENTENCES} sentences or fewer and link to the docs ("Learn more") for the rest. See ${URL}`;
}

export const microcopyLength = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Settings field descriptions stay a short phrase without a closing period, and tooltips stay within two sentences.',
      url: URL,
    },
  },
  create(context) {
    const reported = new Set();

    function report(node, message) {
      const key = `${node.start}:${node.end}:${message}`;
      if (reported.has(key)) return;
      reported.add(key);
      context.report({ node, message });
    }

    function checkFieldDescription(messages) {
      for (const { node, text } of messages) {
        const measured = measureMessage(text);
        if (measured.words > FIELD_DESCRIPTION_WORDS) report(node, tooManyWords(measured.words));
        if (measured.endsWithPeriod) report(node, CLOSING_PERIOD);
      }
    }

    function checkTooltip(messages) {
      for (const { node, text } of messages) {
        const { sentences } = measureMessage(text);
        if (sentences > TOOLTIP_SENTENCES) report(node, tooManySentences(sentences));
      }
    }

    return {
      JSXElement(node) {
        const name = elementName(node.openingElement);
        if (FIELD_DESCRIPTION_ELEMENTS.has(name)) {
          checkFieldDescription(childrenMessages(node.children, context));
          return;
        }
        if (name === 'TooltipContent') {
          checkTooltip(childrenMessages(node.children, context));
          return;
        }
        const props = FIELD_DESCRIPTION_PROPS.get(name);
        if (!props) return;
        for (const attribute of node.openingElement.attributes) {
          if (attribute.type !== 'JSXAttribute' || !props.includes(attributeName(attribute))) {
            continue;
          }
          checkFieldDescription(messagesOf(attribute.value, context));
        }
      },
    };
  },
};

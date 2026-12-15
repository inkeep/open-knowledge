import { docsUrl } from '../docs.mjs';
import { RULE_NAME, STORE_WRITE_CODE } from '../personal-settings-store-forms.mjs';

const URL = docsUrl(RULE_NAME);

const GUARDED_NAMES = new Set(STORE_WRITE_CODE.flatMap((entry) => entry.names));

const MESSAGE = `Only the background process writes your settings and saved themes on this computer, so only its code under packages/cli/src/background-host/ uses the store's write code (${[...GUARDED_NAMES].join(', ')}). Use the background process's /v1/local/me/settings family for personal settings and saved themes, /v1/local/device/settings for device settings, and /v1/local/device/brains/{brainKey}/settings for one brain's settings on this device. See ${URL}`;

function nameOf(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return undefined;
}

export const noPersonalSettingsStoreImport = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Only the background process imports the write code of the stores of your settings and saved themes on this computer.',
      url: URL,
    },
  },
  create(context) {
    function check(node) {
      if (GUARDED_NAMES.has(nameOf(node))) context.report({ node, message: MESSAGE });
    }
    return {
      ImportSpecifier(node) {
        check(node.imported);
      },
      ExportSpecifier(node) {
        if (node.parent?.source) check(node.local);
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== 'Literal') return;
        check(node.property);
      },
      Property(node) {
        if (node.parent?.type === 'ObjectPattern') check(node.key);
      },
    };
  },
};

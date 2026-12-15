import { docsUrl } from '../docs.mjs';
import {
  RULE_NAME,
  STARTUP_READER,
  STARTUP_READER_IMPORTERS,
} from '../personal-settings-reader-forms.mjs';

const URL = docsUrl(RULE_NAME);

const GUARDED_NAME = STARTUP_READER.name;

const MESSAGE = `Read personal settings directly at startup only in the desktop main process or the CLI startup settings module (${STARTUP_READER_IMPORTERS.join(', ')}). Use the background process’s account or device settings endpoint for live reads. See ${URL}`;

function nameOf(node) {
  if (node?.type === 'Identifier') return node.name;
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  return undefined;
}

export const noPersonalSettingsStartupReaderImport = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Only the two startup consumers import the direct personal-settings reader.',
      url: URL,
    },
  },
  create(context) {
    function check(node) {
      if (nameOf(node) === GUARDED_NAME) context.report({ node, message: MESSAGE });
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

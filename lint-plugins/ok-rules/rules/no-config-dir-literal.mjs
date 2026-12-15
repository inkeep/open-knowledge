import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-config-dir-literal');

const MESSAGE = `Config-dir path literal (\`.openknowledge\`, or the retired \`.open-knowledge\` or \`.ok\`) in production source. Build the path from \`OPENKNOWLEDGE_DIR\` in packages/core/src/constants/openknowledge-dir.ts, and test a path segment with \`isReservedConfigSegment\` rather than comparing it to a spelled name. See ${URL}`;

const CONFIG_DIR = String.raw`\.(?:ok|open-knowledge|openknowledge)`;

const SEGMENT_END = String.raw`(?=$|[\\/])`;

const PATH_SEGMENT = new RegExp(String.raw`(?:^|[\\/])${CONFIG_DIR}${SEGMENT_END}`, 'i');

const REGEX_SEGMENT = new RegExp(String.raw`(?<![\w$])\\${CONFIG_DIR}(?![\w-])`, 'i');

const COPY_TAGS = new Set(['t', 'msg']);

function isCopyTemplate(node) {
  const parent = node.parent;
  return (
    parent?.type === 'TaggedTemplateExpression' &&
    parent.quasi === node &&
    parent.tag?.type === 'Identifier' &&
    COPY_TAGS.has(parent.tag.name)
  );
}

function quasiText(quasi) {
  return quasi.value.cooked ?? quasi.value.raw;
}

export const noConfigDirLiteral = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Config-dir paths are built from the core constants, not spelled as .openknowledge, .open-knowledge or .ok literals.',
      url: URL,
    },
  },
  create(context) {
    return {
      Literal(node) {
        if (node.regex) {
          if (REGEX_SEGMENT.test(node.regex.pattern)) context.report({ node, message: MESSAGE });
          return;
        }
        if (typeof node.value !== 'string') return;
        if (PATH_SEGMENT.test(node.value)) context.report({ node, message: MESSAGE });
      },
      TemplateLiteral(node) {
        if (isCopyTemplate(node)) return;
        if (node.quasis.some((quasi) => PATH_SEGMENT.test(quasiText(quasi)))) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
};

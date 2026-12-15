import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-raw-uuid-validator');

const MESSAGE = `Raw UUID validator outside the id module. New Cloud resource IDs are prefixed (\`brn_…\`, \`doc_…\`) while records made earlier keep bare UUIDs, so a check that accepts only a UUID refuses every new ID. Validate a resource ID with \`ResourceIdSchemas[kind]\` or \`isResourceId(kind, value)\` from @inkeep/openknowledge-core/resource-ids. For a value that stays a UUID, a token compared but never looked up, use the module's named token schema (\`RequestIdSchema\`, \`IdempotencyKeySchema\`, \`DocumentEpochSchema\` and the rest), or put \`// oxlint-disable-next-line ok/no-raw-uuid-validator -- <why this value stays a UUID>\` above it. See ${URL}`;

export const UUID_METHODS = ['uuid', 'guid', 'uuidv4', 'uuidv6', 'uuidv7'];

const METHODS = new Set(UUID_METHODS);

export const UUID_SHAPES = [
  /\{8\}-.{0,40}?\{4\}-.{0,40}?\{[34]\}-.{0,40}?\{[34]\}-.{0,40}?\{12\}/s,
  /\{8\}\(\?:-.{0,30}?\{4\}\)\{3\}/s,
  /\[[^\]]*-[^\]]*\]\{36\}/,
];

function hasUuidShape(text) {
  return typeof text === 'string' && UUID_SHAPES.some((shape) => shape.test(text));
}

function propertyName(node) {
  if (node.computed) return node.property?.type === 'Literal' ? node.property.value : undefined;
  return node.property?.name;
}

function keyName(node) {
  if (node.key?.type === 'Identifier' && !node.computed) return node.key.name;
  if (node.key?.type === 'Literal') return node.key.value;
  return undefined;
}

export const noRawUuidValidator = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Resource IDs are validated through the id module, not a raw UUID check, so prefixed IDs pass.',
      url: URL,
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee?.type !== 'MemberExpression') return;
        if (METHODS.has(propertyName(callee))) context.report({ node, message: MESSAGE });
      },
      Literal(node) {
        const text = node.regex ? node.regex.pattern : node.value;
        if (hasUuidShape(text)) context.report({ node, message: MESSAGE });
      },
      TemplateLiteral(node) {
        if (node.quasis.some((quasi) => hasUuidShape(quasi.value?.cooked ?? quasi.value?.raw)))
          context.report({ node, message: MESSAGE });
      },
      Property(node) {
        if (keyName(node) !== 'format') return;
        if (node.value?.type === 'Literal' && node.value.value === 'uuid')
          context.report({ node, message: MESSAGE });
      },
    };
  },
};

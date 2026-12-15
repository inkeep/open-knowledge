import { apiCatalog } from '../api-catalog.mjs';
import { docsUrl } from '../docs.mjs';

export const RULE_NAME = 'no-hand-kept-operation-list';

const URL = docsUrl(RULE_NAME);

const MESSAGE = `Hand-kept operation list: this literal names two or more API operations by operationId, so a new or renamed operation silently falls outside whatever the list decides. Declare the behaviour on each operation's route metadata in its contract and read it with \`getPublicApiMeta\`, or derive the set from the contract with \`listPublicApiProcedures\`. See ${URL}`;

const MINIMUM = 2;

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked;
  return undefined;
}

function keyName(property) {
  if (property.type !== 'Property' || property.computed) return undefined;
  return property.key.type === 'Identifier' ? property.key.name : stringValue(property.key);
}

export const noHandKeptOperationList = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Per-operation behaviour is declared on the operation in the contract, never chosen by a hand-kept list of operationIds.',
      url: URL,
    },
  },
  create(context) {
    const { operationIds } = apiCatalog();
    const counted = (values) => values.filter((value) => operationIds.has(value)).length;
    return {
      ArrayExpression(node) {
        if (counted(node.elements.map(stringValue)) >= MINIMUM)
          context.report({ node, message: MESSAGE });
      },
      ObjectExpression(node) {
        if (counted(node.properties.map(keyName)) >= MINIMUM)
          context.report({ node, message: MESSAGE });
      },
      SwitchStatement(node) {
        if (counted(node.cases.map((entry) => stringValue(entry.test))) >= MINIMUM)
          context.report({ node, message: MESSAGE });
      },
    };
  },
};

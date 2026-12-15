import { attributeName } from './jsx.mjs';

export function findAttribute(openingElement, name) {
  return (
    openingElement.attributes.find(
      (attribute) => attribute.type === 'JSXAttribute' && attributeName(attribute) === name,
    ) ?? null
  );
}

export function hasSpread(openingElement) {
  return openingElement.attributes.some((attribute) => attribute.type === 'JSXSpreadAttribute');
}

export function staticString(value) {
  if (value?.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value?.type !== 'JSXExpressionContainer') return null;
  const expression = value.expression;
  if (expression.type === 'Literal' && typeof expression.value === 'string') {
    return expression.value;
  }
  if (expression.type === 'TemplateLiteral' && expression.expressions.length === 0) {
    return expression.quasis[0].value.cooked;
  }
  return null;
}

export function staticProp(openingElement, name) {
  const attribute = findAttribute(openingElement, name);
  return attribute === null ? null : staticString(attribute.value);
}

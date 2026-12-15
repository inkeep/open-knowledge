export const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);

export function resolveVariable(sourceCode, identifier) {
  for (let scope = sourceCode.getScope(identifier); scope; scope = scope.upper) {
    const variable = scope.set.get(identifier.name);
    if (variable && variable.defs.length > 0) return variable;
  }
  return null;
}

export function sameFileFunction(identifier, context) {
  if (identifier?.type !== 'Identifier' && identifier?.type !== 'JSXIdentifier') return null;
  const variable = resolveVariable(context.sourceCode, identifier);
  if (variable?.defs.length !== 1) return null;
  const [definition] = variable.defs;
  if (definition.type === 'FunctionName') return definition.node;
  if (definition.type !== 'Variable' || definition.parent?.kind !== 'const') return null;
  const init = definition.node.init;
  return FUNCTION_TYPES.has(init?.type) ? init : null;
}

export function returnedExpressions(fn, visitorKeys) {
  if (fn.body.type !== 'BlockStatement') return [fn.body];
  const returned = [];
  const visit = (node) => {
    if (FUNCTION_TYPES.has(node.type)) return;
    if (node.type === 'ReturnStatement') {
      if (node.argument) returned.push(node.argument);
      return;
    }
    for (const key of visitorKeys[node.type] ?? []) {
      const value = node[key];
      if (Array.isArray(value)) {
        for (const item of value) if (item) visit(item);
      } else if (value) {
        visit(value);
      }
    }
  };
  for (const statement of fn.body.body) visit(statement);
  return returned;
}

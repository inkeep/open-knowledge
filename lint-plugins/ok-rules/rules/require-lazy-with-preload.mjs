import { resolveVariable } from '../binding.mjs';
import { docsUrl } from '../docs.mjs';

const URL = docsUrl('require-lazy-with-preload');
const MESSAGE = `Raw React.lazy hides its loads from the browser-test harness. Use lazyWithPreload from @/lib/lazy-with-preload. See ${URL}`;

function nameOf(node, computed = false) {
  if (node.type === 'Identifier') return computed ? undefined : node.name;
  return node.type === 'Literal' ? node.value : undefined;
}

export const requireLazyWithPreload = {
  meta: {
    type: 'problem',
    docs: { description: 'Register app lazy loaders through lazyWithPreload.', url: URL },
  },
  create(context) {
    const namespaces = new Set();
    function isReactNamespace(node) {
      if (node.type !== 'Identifier' || !namespaces.has(node.name)) return false;
      const variable = resolveVariable(context.sourceCode, node);
      return variable?.defs.every((def) => def.type === 'ImportBinding') ?? false;
    }
    return {
      Program(node) {
        for (const statement of node.body) {
          if (statement.type !== 'ImportDeclaration') continue;
          if (statement.source.value !== 'react' || statement.importKind === 'type') continue;
          for (const specifier of statement.specifiers) {
            if (
              specifier.type === 'ImportDefaultSpecifier' ||
              specifier.type === 'ImportNamespaceSpecifier'
            ) {
              namespaces.add(specifier.local.name);
            } else if (specifier.importKind !== 'type' && nameOf(specifier.imported) === 'lazy') {
              context.report({ node: specifier, message: MESSAGE });
            }
          }
        }
      },
      MemberExpression(node) {
        if (isReactNamespace(node.object) && nameOf(node.property, node.computed) === 'lazy') {
          context.report({ node, message: MESSAGE });
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'ObjectPattern' || node.init === null || !isReactNamespace(node.init))
          return;
        for (const property of node.id.properties) {
          if (property.type === 'Property' && nameOf(property.key, property.computed) === 'lazy') {
            context.report({ node: property, message: MESSAGE });
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source?.value !== 'react' || node.exportKind === 'type') return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== 'type' && nameOf(specifier.local) === 'lazy') {
            context.report({ node: specifier, message: MESSAGE });
          }
        }
      },
    };
  },
};

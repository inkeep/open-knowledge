import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveVariable } from './binding.mjs';

const NOTICE_MODULE = fileURLToPath(new URL('../../packages/app/src/lib/toast', import.meta.url));

function importedName(specifier) {
  const imported = specifier.imported;
  if (!imported) return '';
  return imported.type === 'Identifier' ? imported.name : String(imported.value ?? '');
}

function isNoticeModule(source, filename) {
  const path = source.replace(/\.(?:js|ts)$/, '');
  return (
    path === '@/lib/toast' ||
    (path.startsWith('.') && resolve(dirname(filename), path) === NOTICE_MODULE)
  );
}

export function noticeToastBindings(program, filename) {
  const direct = new Set();
  const namespaces = new Set();
  for (const statement of program.body ?? []) {
    if (statement.type !== 'ImportDeclaration') continue;
    if (!isNoticeModule(statement.source.value, filename) || statement.importKind === 'type')
      continue;
    for (const specifier of statement.specifiers ?? []) {
      if (specifier.type === 'ImportNamespaceSpecifier') {
        namespaces.add(specifier.local.name);
      } else if (
        specifier.type === 'ImportSpecifier' &&
        specifier.importKind !== 'type' &&
        importedName(specifier) === 'toast'
      ) {
        direct.add(specifier.local.name);
      }
    }
  }
  return { direct, namespaces };
}

function resolvesToImport(sourceCode, identifier) {
  const variable = resolveVariable(sourceCode, identifier);
  return variable?.defs.every((def) => def.type === 'ImportBinding') ?? false;
}

function isImportedAs(node, names, sourceCode) {
  return node?.type === 'Identifier' && names.has(node.name) && resolvesToImport(sourceCode, node);
}

function isToastObject(node, bindings, sourceCode) {
  if (node?.type === 'Identifier') return isImportedAs(node, bindings.direct, sourceCode);
  return (
    node?.type === 'MemberExpression' &&
    !node.computed &&
    node.property?.type === 'Identifier' &&
    node.property.name === 'toast' &&
    isImportedAs(node.object, bindings.namespaces, sourceCode)
  );
}

export function isNoticeTextProperty(property, bindings, sourceCode) {
  if (property.computed) return false;
  const key = property.key.name ?? property.key.value;
  if (key !== 'title' && key !== 'description') return false;
  let options = property.parent;
  while (
    options.parent?.type === 'TSAsExpression' ||
    options.parent?.type === 'TSSatisfiesExpression'
  )
    options = options.parent;
  const call = options.parent;
  return (
    call?.type === 'CallExpression' &&
    call.arguments[0] === options &&
    call.callee.type === 'MemberExpression' &&
    !call.callee.computed &&
    call.callee.property.type === 'Identifier' &&
    call.callee.property.name === 'show' &&
    isToastObject(call.callee.object, bindings, sourceCode)
  );
}

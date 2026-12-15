import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACCESSOR,
  COUNT_EVERY_SITE_ENV,
  EXEMPTIONS_FILE,
  NO_REASON_PREFIX,
  parseExemptions,
  RAW_BROWSER_STORAGE,
  RULE_NAME,
  UNLISTED_PREFIX,
} from '../browser-storage-forms.mjs';
import { docsUrl } from '../docs.mjs';
import { canonicalPath, scopedFilename } from '../scope.mjs';

const URL = docsUrl(RULE_NAME);

const ACCESSOR_HINT = `localItem or sessionItem from ${ACCESSOR}, with a scope that says how the value is cleaned up`;

function unlistedMessage(form) {
  return `${UNLISTED_PREFIX}${form}). Make the name and reach it through the accessor: ${ACCESSOR_HINT}. See ${URL}`;
}

const NO_REASON_MESSAGE = `${NO_REASON_PREFIX} Give it because: '<why every brain and account shares this value>', as a non-blank string literal, so a reader can see why the value is not cleaned up with a brain or an account. See ${URL}`;

const REPO_ROOT = canonicalPath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));

const EXEMPTIONS = parseExemptions(readFileSync(resolve(REPO_ROOT, EXEMPTIONS_FILE), 'utf8'));

const GLOBALS = new Set(RAW_BROWSER_STORAGE.globals);
const EVENTS = new Set(RAW_BROWSER_STORAGE.events);
const ENTRY_POINTS = new Map(
  RAW_BROWSER_STORAGE.entryPoints.map(({ module, names }) => [module, new Set(names)]),
);
const LISTENER_METHODS = new Set(['addEventListener', 'removeEventListener']);
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?)$/;
const TYPE_NODE = /^TS(?!AsExpression$|NonNullExpression$|SatisfiesExpression$|InstantiationExpression$|TypeAssertion$)/;

function stringValue(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0].value.cooked;
  return undefined;
}

function memberName(node) {
  if (!node.computed) return node.property.type === 'Identifier' ? node.property.name : undefined;
  return stringValue(node.property);
}

function keyName(property) {
  if (property.computed) return stringValue(property.key);
  if (property.key.type === 'Identifier') return property.key.name;
  return stringValue(property.key);
}

function inTypePosition(context, node) {
  for (const ancestor of context.sourceCode.getAncestors(node).reverse()) {
    if (TYPE_NODE.test(ancestor.type)) return true;
    if (ancestor.type === 'Program' || ancestor.type.endsWith('Statement')) return false;
  }
  return false;
}

function resolvedModule(source, filename) {
  let path;
  if (source.startsWith('@/')) path = `packages/app/src/${source.slice(2)}`;
  else if (source.startsWith('./') || source.startsWith('../'))
    path = posix.join(posix.dirname(filename), source);
  else return source;
  return posix.normalize(path).replace(SOURCE_EXTENSION, '');
}

function isAppWideScope(node) {
  return node.properties.some(
    (property) =>
      property.type === 'Property' &&
      !property.computed &&
      keyName(property) === 'per' &&
      stringValue(property.value) === 'app',
  );
}

function statesReason(node) {
  const because = node.properties.find(
    (property) => property.type === 'Property' && keyName(property) === 'because',
  );
  const reason = because === undefined ? undefined : stringValue(because.value);
  return reason !== undefined && reason.trim().length > 0;
}

export const noRawBrowserStorage = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Browser storage is reached only through the accessor, which makes each name from its scope; direct access outside it is limited to the files the exempt list names.',
      url: URL,
    },
  },
  create(context) {
    const filename = scopedFilename(context, REPO_ROOT);
    const sites = [];
    const claimed = new Set();
    const add = (node, form) => {
      if (claimed.has(node)) return;
      claimed.add(node);
      sites.push({ node, form });
    };

    function addGlobalReferences() {
      const globalScope = context.sourceCode.scopeManager.globalScope;
      if (globalScope === null) return;
      for (const reference of globalScope.through) {
        const identifier = reference.identifier;
        if (!GLOBALS.has(identifier.name) || inTypePosition(context, identifier)) continue;
        add(identifier, `the ${identifier.name} global`);
      }
    }

    function addEntryPointUses(declaration, names, source) {
      for (const specifier of declaration.specifiers) {
        if (specifier.importKind === 'type') continue;
        const [variable] = context.sourceCode.getDeclaredVariables(specifier);
        const references = variable?.references ?? [];
        if (specifier.type === 'ImportNamespaceSpecifier') {
          for (const reference of references) {
            const parent = reference.identifier.parent;
            if (parent?.type !== 'MemberExpression' || parent.object !== reference.identifier)
              continue;
            const name = memberName(parent);
            if (names.has(name)) add(parent, `${name} from ${source}, which reaches browser storage under the name it is given`);
          }
          continue;
        }
        if (specifier.type !== 'ImportSpecifier') continue;
        const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value;
        if (!names.has(imported)) continue;
        for (const reference of references) {
          if (inTypePosition(context, reference.identifier)) continue;
          add(reference.identifier, `${imported} from ${source}, which reaches browser storage under the name it is given`);
        }
      }
    }

    return {
      MemberExpression(node) {
        const name = memberName(node);
        if (name === undefined) return;
        if (node.computed) claimed.add(node.property);
        if (GLOBALS.has(name)) add(node, `${name} read as a property`);
        else if (name === 'onstorage') add(node, 'an onstorage handler');
      },
      Property(node) {
        const name = keyName(node);
        if (name === undefined || !GLOBALS.has(name)) return;
        claimed.add(node.key);
        if (node.parent?.type === 'ObjectPattern') add(node, `${name} destructured`);
        else add(node, `${name} passed on under its name`);
      },
      CallExpression(node) {
        const callee = node.callee;
        const method =
          callee.type === 'MemberExpression'
            ? memberName(callee)
            : callee.type === 'Identifier'
              ? callee.name
              : undefined;
        if (!LISTENER_METHODS.has(method)) return;
        const event = stringValue(node.arguments[0]);
        if (event === undefined || !EVENTS.has(event)) return;
        claimed.add(node.arguments[0]);
        add(node, `a ${event} event listener`);
      },
      Literal(node) {
        if (typeof node.value !== 'string' || !GLOBALS.has(node.value)) return;
        if (claimed.has(node) || inTypePosition(context, node)) return;
        add(node, `the name ${node.value} as a string`);
      },
      TemplateLiteral(node) {
        const value = stringValue(node);
        if (value === undefined || !GLOBALS.has(value)) return;
        if (claimed.has(node) || inTypePosition(context, node)) return;
        add(node, `the name ${value} as a string`);
      },
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        const names = ENTRY_POINTS.get(resolvedModule(node.source.value, filename));
        if (names !== undefined) addEntryPointUses(node, names, node.source.value);
      },
      ImportExpression(node) {
        const source = stringValue(node.source);
        if (source !== undefined && ENTRY_POINTS.has(resolvedModule(source, filename)))
          add(node, `a dynamic import of ${source}, whose exports reach browser storage under the name they are given`);
      },
      ExportNamedDeclaration(node) {
        if (node.source === null || node.exportKind === 'type') return;
        const names = ENTRY_POINTS.get(resolvedModule(node.source.value, filename));
        if (names === undefined) return;
        for (const specifier of node.specifiers) {
          const local = specifier.local.type === 'Identifier' ? specifier.local.name : specifier.local.value;
          if (names.has(local))
            add(specifier, `a re-export of ${local}, which reaches browser storage under the name it is given`);
        }
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === 'type') return;
        if (ENTRY_POINTS.has(resolvedModule(node.source.value, filename)))
          add(node, `a re-export of everything in ${node.source.value}, whose exports reach browser storage under the name they are given`);
      },
      ObjectExpression(node) {
        if (isAppWideScope(node) && !statesReason(node))
          context.report({ node, message: NO_REASON_MESSAGE });
      },
      'Program:exit'() {
        addGlobalReferences();
        if (sites.length === 0) return;
        if (process.env[COUNT_EVERY_SITE_ENV] !== '1' && EXEMPTIONS.has(filename)) return;
        for (const { node, form } of sites) context.report({ node, message: unlistedMessage(form) });
      },
    };
  },
};

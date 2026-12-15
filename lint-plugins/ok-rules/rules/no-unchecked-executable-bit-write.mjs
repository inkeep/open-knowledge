import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-unchecked-executable-bit-write');

const COLUMN_MESSAGE = `Executable bit written outside its writers. Write the executable column of assets, docs or uploads only through the catalog statements (sqlCreateAsset, sqlReplaceAssetContent, sqlSetDocExecutable) and the upload record statements, so the bit comes only from a request whose folder sync identity validated. See ${URL}`;

const WRITER_MESSAGE = `Executable bit writer called outside the identity-checked writers. Set a document's bit through a document_mode folder sync operation or create-page, and a stored file's bit through executable on an asset_create or asset_update folder sync operation; each takes the bound folder identity from boundFolderEvidence or boundFolderIdentityOf before the writer runs. A sanctioned writer site carries an oxlint-disable-next-line naming where its bit comes from. See ${URL}`;

const ALIAS_MESSAGE = `Executable bit writer held as a value outside the identity-checked writers, where its calls cannot be checked: through a computed or assigned member, a bind, a renamed destructure or import, or a fallback. Call the writer by its own name; set a document's bit through a document_mode folder sync operation or create-page, and a stored file's bit through executable on an asset_create or asset_update folder sync operation. See ${URL}`;

const IDENTITY_MESSAGE = `Bound folder identity minted outside the folder sync check, by a cast, a type guard, a type argument or a test-only helper. A BoundFolderIdentity comes only from boundFolderIdentityOf(admission, headers, credential) or boundFolderEvidence, which check the folder sync identity on a bearer the sync client holds; take it from them. See ${URL}`;

const IDENTITY_TYPES = new Set(['BoundFolderIdentity', 'BoundFolderEvidence']);

const MINTING_HELPERS = new Set(['boundFolderIdentityForTest']);

const IDENTITY_PROPERTY = 'boundFolder';

const ERASED_TYPES = new Set(['TSNeverKeyword', 'TSAnyKeyword']);

const BIT_TABLES = ['assets', 'docs', 'uploads'];

const DRIZZLE_TABLES = new Set(BIT_TABLES);

const WRITERS = new Set([
  'sqlCreateAsset',
  'sqlReplaceAssetContent',
  'sqlSetDocExecutable',
  'setExecutable',
  'sqlInsertUpload',
]);

const QUOTE = '["`\\[]?';
const UNQUOTE = '["`\\]]?';
const TABLE = String.raw`${QUOTE}(?:\w+${UNQUOTE}\.${QUOTE})?(?:${BIT_TABLES.join('|')})${UNQUOTE}(?!\w)`;

const INSERT_COLUMNS = new RegExp(
  String.raw`\b(?:insert|replace)\s+(?:or\s+\w+\s+)?into\s+${TABLE}\s*\(([^)]*)\)`,
  'gi',
);

const UPDATE_SET = new RegExp(
  String.raw`\bupdate\s+(?:or\s+\w+\s+)?${TABLE}(?:\s+(?:as\s+)?(?!set\b)\w+)?\s+set\b([\s\S]*?)(?=\bwhere\b|\breturning\b|\bfrom\b|;|$)`,
  'gi',
);

const UPSERT_SET = new RegExp(
  String.raw`\b(?:insert|replace)\s+(?:or\s+\w+\s+)?into\s+${TABLE}[^;]*?\bdo\s+update\s+set\b([\s\S]*?)(?=\bwhere\b|\breturning\b|;|$)`,
  'gi',
);

const NAMES_COLUMN = new RegExp(String.raw`(?:^|[\s,(.])${QUOTE}executable${UNQUOTE}(?!\w)`, 'i');

const ASSIGNS_COLUMN = new RegExp(
  String.raw`(?:^|[\s,.])${QUOTE}executable${UNQUOTE}\s*=(?!=)`,
  'i',
);

function writesBitColumn(text) {
  for (const match of text.matchAll(INSERT_COLUMNS)) {
    if (NAMES_COLUMN.test(match[1])) return true;
  }
  for (const match of text.matchAll(UPDATE_SET)) {
    if (ASSIGNS_COLUMN.test(match[1])) return true;
  }
  for (const match of text.matchAll(UPSERT_SET)) {
    if (ASSIGNS_COLUMN.test(match[1])) return true;
  }
  return false;
}

function templateText(node) {
  return node.quasis
    .map(
      (quasi, index) =>
        (quasi.value.cooked ?? quasi.value.raw) + (index < node.expressions.length ? '?' : ''),
    )
    .join('');
}

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0)
    return node.quasis[0].value.cooked ?? undefined;
  return undefined;
}

function memberName(node) {
  if (node?.type !== 'MemberExpression') return undefined;
  if (node.computed) return staticString(node.property);
  return node.property.type === 'Identifier' ? node.property.name : undefined;
}

function nameOf(node) {
  if (node?.type === 'Identifier') return node.name;
  return memberName(node);
}

function keyName(property) {
  if (property.type !== 'Property') return undefined;
  if (property.computed) return staticString(property.key);
  if (property.key.type === 'Identifier') return property.key.name;
  return typeof property.key.value === 'string' ? property.key.value : undefined;
}

function isCallee(node) {
  return node.parent?.type === 'CallExpression' && node.parent.callee === node;
}

function isAbsent(node) {
  return (
    (node.type === 'Identifier' && node.name === 'undefined') ||
    (node.type === 'Literal' && node.value === null)
  );
}

const PRESENCE_OPERATORS = new Set(['===', '!==', '==', '!=']);

function isPresenceCheck(node) {
  const parent = node.parent;
  if (parent?.type === 'UnaryExpression')
    return parent.operator === 'typeof' || parent.operator === '!';
  if (parent?.type === 'BinaryExpression' && PRESENCE_OPERATORS.has(parent.operator))
    return isAbsent(parent.left === node ? parent.right : parent.left);
  return parent?.type === 'TSTypeQuery';
}

function holdsWriter(node) {
  return !isCallee(node) && !isPresenceCheck(node);
}

function boundUnderOwnName(property, key) {
  const target =
    property.value?.type === 'AssignmentPattern' ? property.value.left : property.value;
  return target?.type === 'Identifier' && target.name === key;
}

function namesBitProperty(object) {
  return (
    object?.type === 'ObjectExpression' &&
    object.properties.some((property) => keyName(property) === 'executable')
  );
}

function drizzleTableOf(call) {
  let current = call.callee.type === 'MemberExpression' ? call.callee.object : undefined;
  while (current?.type === 'CallExpression') {
    const name = nameOf(current.callee);
    if (name === 'update' || name === 'insert') {
      const table = nameOf(current.arguments[0]);
      return table !== undefined && DRIZZLE_TABLES.has(table) ? table : undefined;
    }
    current = current.callee.type === 'MemberExpression' ? current.callee.object : undefined;
  }
  return undefined;
}

function upsertSetOf(call) {
  const options = call.arguments[0];
  if (options?.type !== 'ObjectExpression') return undefined;
  return options.properties.find((property) => keyName(property) === 'set')?.value;
}

function writesBitThroughDrizzle(call) {
  const name = nameOf(call.callee);
  const row =
    name === 'set' || name === 'values'
      ? call.arguments[0]
      : name === 'onConflictDoUpdate'
        ? upsertSetOf(call)
        : undefined;
  return namesBitProperty(row) && drizzleTableOf(call) !== undefined;
}

function importedName(specifier) {
  const imported = specifier.imported;
  if (imported?.type === 'Identifier') return imported.name;
  return typeof imported?.value === 'string' ? imported.value : undefined;
}

const TYPE_CHILDREN = [
  'types',
  'typeAnnotation',
  'elementType',
  'elementTypes',
  'typeArguments',
  'typeParameters',
  'params',
  'members',
  'returnType',
  'parameters',
  'objectType',
  'indexType',
  'checkType',
  'extendsType',
  'trueType',
  'falseType',
  'constraint',
  'nameType',
  'typeParameter',
  'body',
  'extends',
];

function rightmostName(entity) {
  if (entity?.type === 'TSQualifiedName') return entity.right.name;
  return nameOf(entity);
}

function namedType(type) {
  if (type.type === 'TSTypeReference') return rightmostName(type.typeName);
  if (type.type === 'TSImportType') return rightmostName(type.qualifier);
  if (type.type === 'TSInterfaceHeritage') return rightmostName(type.expression);
  return undefined;
}

function referencedTypeNames(type, names = []) {
  if (type === null || typeof type !== 'object') return names;
  if (Array.isArray(type)) {
    for (const member of type) referencedTypeNames(member, names);
    return names;
  }
  const named = namedType(type);
  if (named !== undefined) names.push(named);
  for (const key of TYPE_CHILDREN) referencedTypeNames(type[key], names);
  return names;
}

function exportedName(specifier) {
  const exported = specifier.exported;
  if (exported?.type === 'Identifier') return exported.name;
  return typeof exported?.value === 'string' ? exported.value : undefined;
}

function localName(specifier) {
  const local = specifier.local;
  if (local?.type === 'Identifier') return local.name;
  return typeof local?.value === 'string' ? local.value : undefined;
}

function erasedCast(node) {
  return (
    (node?.type === 'TSAsExpression' || node?.type === 'TSTypeAssertion') &&
    ERASED_TYPES.has(node.typeAnnotation?.type)
  );
}

function brandedNames(aliases) {
  const branded = new Set(IDENTITY_TYPES);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [alias, targets] of aliases) {
      if (!branded.has(alias) && targets.some((target) => branded.has(target))) {
        branded.add(alias);
        grew = true;
      }
    }
  }
  return branded;
}

export const noUncheckedExecutableBitWrite = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Only the identity-checked writers set the executable bit of a stored file or a document.',
      url: URL,
    },
  },
  create(context) {
    const aliases = new Map();
    const typedMints = [];
    const alias = (name, targets) => aliases.set(name, [...(aliases.get(name) ?? []), ...targets]);
    const mintsThrough = (node, type) =>
      typedMints.push({ node, names: referencedTypeNames(type) });
    const castTo = (node) => mintsThrough(node, node.typeAnnotation);
    const typeArgumentsOf = (node) => {
      const typeArguments = node.typeArguments ?? node.typeParameters;
      if (typeArguments) mintsThrough(node, typeArguments);
    };
    return {
      Literal(node) {
        if (typeof node.value === 'string' && writesBitColumn(node.value))
          context.report({ node, message: COLUMN_MESSAGE });
      },
      TemplateLiteral(node) {
        if (writesBitColumn(templateText(node))) context.report({ node, message: COLUMN_MESSAGE });
      },
      CallExpression(node) {
        typeArgumentsOf(node);
        if (writesBitThroughDrizzle(node)) {
          context.report({ node, message: COLUMN_MESSAGE });
          return;
        }
        if (node.callee.type === 'Identifier' && MINTING_HELPERS.has(node.callee.name)) {
          context.report({ node, message: IDENTITY_MESSAGE });
          return;
        }
        if (WRITERS.has(nameOf(node.callee))) context.report({ node, message: WRITER_MESSAGE });
      },
      NewExpression: typeArgumentsOf,
      TaggedTemplateExpression: typeArgumentsOf,
      TSInstantiationExpression: typeArgumentsOf,
      Property(node) {
        if (keyName(node) === IDENTITY_PROPERTY && erasedCast(node.value))
          context.report({ node: node.value, message: IDENTITY_MESSAGE });
      },
      MemberExpression(node) {
        const name = memberName(node);
        if (MINTING_HELPERS.has(name)) context.report({ node, message: IDENTITY_MESSAGE });
        else if (WRITERS.has(name) && holdsWriter(node))
          context.report({ node, message: ALIAS_MESSAGE });
      },
      ObjectPattern(node) {
        for (const property of node.properties) {
          const key = keyName(property);
          if (MINTING_HELPERS.has(key))
            context.report({ node: property, message: IDENTITY_MESSAGE });
          else if (WRITERS.has(key) && !boundUnderOwnName(property, key))
            context.report({ node: property, message: ALIAS_MESSAGE });
        }
      },
      ImportSpecifier(node) {
        const imported = importedName(node);
        if (MINTING_HELPERS.has(imported)) context.report({ node, message: IDENTITY_MESSAGE });
        else if (IDENTITY_TYPES.has(imported)) alias(localName(node), [imported]);
        else if (WRITERS.has(imported) && localName(node) !== imported)
          context.report({ node, message: ALIAS_MESSAGE });
      },
      ExportSpecifier(node) {
        const local = localName(node);
        if (MINTING_HELPERS.has(local) && exportedName(node) !== local)
          context.report({ node, message: IDENTITY_MESSAGE });
      },
      TSTypeAliasDeclaration(node) {
        alias(node.id.name, referencedTypeNames(node.typeAnnotation));
      },
      TSInterfaceDeclaration(node) {
        alias(node.id.name, referencedTypeNames([node.extends, node.body]));
      },
      TSAsExpression: castTo,
      TSTypeAssertion: castTo,
      TSTypePredicate(node) {
        mintsThrough(node, node.typeAnnotation);
      },
      'Program:exit'() {
        for (const scope of context.sourceCode.scopeManager.scopes) {
          for (const variable of scope.variables) {
            if (!WRITERS.has(variable.name)) continue;
            for (const reference of variable.references) {
              if (reference.isRead() && holdsWriter(reference.identifier))
                context.report({ node: reference.identifier, message: ALIAS_MESSAGE });
            }
          }
        }
        const branded = brandedNames(aliases);
        for (const { node, names } of typedMints) {
          if (names.some((name) => branded.has(name)))
            context.report({ node, message: IDENTITY_MESSAGE });
        }
      },
    };
  },
};

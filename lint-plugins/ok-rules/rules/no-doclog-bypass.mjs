import { dirname, resolve } from 'node:path';
import { docsUrl } from '../docs.mjs';

const URL = docsUrl('no-doclog-bypass');

const INSERT_MESSAGE = `Direct insert into the update log or keyframes outside DocLog. Append through DocLog's API in packages/sqlite-storage/src/doclog (appendLogUpdate, appendLogUpdates, appendLogRowAtSeq, appendLogRowChunk, writeLogKeyframe) so the stored head and per-document log state stay exact. See ${URL}`;

const HEAD_MESSAGE = `Document head read from doc_updates outside DocLog, as MAX(seq) or as the newest seq (ORDER BY seq DESC LIMIT 1). Read the stored head with readLogHead or storedLogHeadSql from packages/sqlite-storage/src/doclog/log-state.ts, because pruning deletes old log rows and the highest seq left is not the head. See ${URL}`;

const PRIMITIVE_MESSAGE = `Log insert primitive imported outside DocLog. Append through DocLog's API in packages/sqlite-storage/src/doclog (appendLogUpdate, appendLogUpdates, appendLogRowAtSeq, appendLogRowChunk, writeLogKeyframe) instead of calling the payload insert primitives directly. See ${URL}`;

const LOG_TABLES = new Map([
  ['docUpdates', 'doc_updates'],
  ['docUpdateChunks', 'doc_update_chunks'],
  ['docKeyframes', 'doc_keyframes'],
  ['docKeyframeChunks', 'doc_keyframe_chunks'],
]);

const INSERT_PRIMITIVES = new Set(['insertUpdate', 'insertKeyframe', 'insertBinaryChunks']);

const PAYLOADS_PACKAGE = /^@inkeep\/openknowledge-sqlite-storage\/persistence\/payloads(?:\.ts)?$/;

const PAYLOADS_FILE =
  /(?:^|[\\/])packages[\\/]sqlite-storage[\\/]src[\\/]persistence[\\/]payloads(?:\.ts)?$/;

const QUOTE = '["`\\[]?';
const UNQUOTE = '["`\\]]?';

const LOG_INSERT = new RegExp(
  String.raw`\b(?:insert|replace)\s+(?:or\s+\w+\s+)?into\s+${QUOTE}(?:\w+${UNQUOTE}\.${QUOTE})?(?:${[...LOG_TABLES.values()].join('|')})${UNQUOTE}(?!\w)`,
  'i',
);

const MAX_SEQ = new RegExp(
  String.raw`\bmax\s*\(\s*(?:${QUOTE}(\w+)${UNQUOTE}\.)?${QUOTE}seq${UNQUOTE}\s*\)`,
  'gi',
);

const NEXT_FROM = new RegExp(String.raw`\bfrom\s+${QUOTE}(\w+)${UNQUOTE}`, 'i');

const CLAUSE_KEYWORDS = 'where|order|limit|group|having|join|inner|left|right|full|cross|natural|union';

const SEQ_ONLY_FROM_LOG = new RegExp(
  String.raw`\bselect\s+(?:${QUOTE}(\w+)${UNQUOTE}\.)?${QUOTE}seq${UNQUOTE}(?:\s+(?:as\s+)?${QUOTE}\w+${UNQUOTE})?\s+from\s+${QUOTE}(?:\w+${UNQUOTE}\.${QUOTE})?doc_updates${UNQUOTE}(?!\w)(?:\s+(?:as\s+)?(?!(?:${CLAUSE_KEYWORDS})\b)${QUOTE}(\w+)${UNQUOTE}(?!\w))?`,
  'gi',
);

const NEWEST_FIRST_LIMIT_ONE = new RegExp(
  String.raw`\border\s+by\s+(?:${QUOTE}(\w+)${UNQUOTE}\.)?${QUOTE}seq${UNQUOTE}\s+desc\b[\s\S]*?\blimit\s+1(?![\d.,])`,
  'i',
);

function logTableOf(node) {
  if (node?.type === 'Identifier') return LOG_TABLES.get(node.name);
  if (node?.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier') {
    return LOG_TABLES.get(node.property.name);
  }
  return undefined;
}

function columnOf(node) {
  if (node?.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') {
    return undefined;
  }
  const table = logTableOf(node.object);
  return table ? `${table}.${node.property.name}` : undefined;
}

function renderExpression(expression) {
  return logTableOf(expression) ?? columnOf(expression) ?? '?';
}

function templateText(node) {
  return node.quasis
    .map((quasi, index) => {
      const text = quasi.value.cooked ?? quasi.value.raw;
      const expression = node.expressions[index];
      return expression ? text + renderExpression(expression) : text;
    })
    .join('');
}

function aliasesDocUpdates(text, alias) {
  return new RegExp(
    String.raw`\bdoc_updates${UNQUOTE}\s+(?:as\s+)?${QUOTE}${alias}${UNQUOTE}(?!\w)`,
    'i',
  ).test(text);
}

function readsHeadAsMaxSeq(text) {
  for (const match of text.matchAll(MAX_SEQ)) {
    const qualifier = match[1];
    if (qualifier === undefined) {
      const from = NEXT_FROM.exec(text.slice(match.index + match[0].length));
      if (from?.[1].toLowerCase() === 'doc_updates') return true;
    } else if (qualifier.toLowerCase() === 'doc_updates' || aliasesDocUpdates(text, qualifier)) {
      return true;
    }
  }
  return false;
}

function namesLog(qualifier, alias) {
  if (qualifier === undefined) return true;
  const name = qualifier.toLowerCase();
  return name === 'doc_updates' || name === alias?.toLowerCase();
}

function outerClauses(text, start) {
  let depth = 0;
  let clauses = '';
  for (const char of text.slice(start)) {
    if (char === '(') {
      if (depth === 0) clauses += ' ';
      depth += 1;
    } else if (char === ')') {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0) {
      if (char === ';') break;
      clauses += char;
    }
  }
  return clauses;
}

function readsHeadAsNewestSeq(text) {
  for (const match of text.matchAll(SEQ_ONLY_FROM_LOG)) {
    const [, projected, alias] = match;
    if (!namesLog(projected, alias)) continue;
    const order = NEWEST_FIRST_LIMIT_ONE.exec(outerClauses(text, match.index + match[0].length));
    if (order && namesLog(order[1], alias)) return true;
  }
  return false;
}

function judgeText(context, node, text) {
  if (LOG_INSERT.test(text)) context.report({ node, message: INSERT_MESSAGE });
  else if (readsHeadAsMaxSeq(text) || readsHeadAsNewestSeq(text)) {
    context.report({ node, message: HEAD_MESSAGE });
  }
}

function importsPayloads(context, source) {
  if (PAYLOADS_PACKAGE.test(source)) return true;
  if (!source.startsWith('.')) return false;
  return PAYLOADS_FILE.test(resolve(dirname(context.physicalFilename ?? context.filename), source));
}

function calleeProperty(node) {
  const callee = node.callee;
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
  return callee.property.type === 'Identifier' ? callee.property.name : undefined;
}

function chainedCalls(node) {
  const calls = new Map();
  let call = node;
  while (call?.type === 'CallExpression') {
    const name = calleeProperty(call);
    if (name === undefined) break;
    calls.set(name, call.arguments);
    call = call.callee.object;
  }
  return calls;
}

function projectsOnlyLogSeq(projection) {
  if (projection?.type !== 'ObjectExpression' || projection.properties.length !== 1) return false;
  const [property] = projection.properties;
  return property.type === 'Property' && columnOf(property.value) === 'doc_updates.seq';
}

function ordersNewestLogSeqFirst(order) {
  const [first] = order ?? [];
  return (
    first?.type === 'CallExpression' &&
    first.callee.type === 'Identifier' &&
    first.callee.name === 'desc' &&
    columnOf(first.arguments[0]) === 'doc_updates.seq'
  );
}

function readsNewestLogSeq(node) {
  const [count] = node.arguments;
  if (calleeProperty(node) !== 'limit' || count?.type !== 'Literal' || count.value !== 1) {
    return false;
  }
  const calls = chainedCalls(node);
  return projectsOnlyLogSeq(calls.get('select')?.[0]) && ordersNewestLogSeqFirst(calls.get('orderBy'));
}

export const noDoclogBypass = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Only DocLog inserts into the update log and keyframes, or reads a document head, in TypeScript.',
      url: URL,
    },
  },
  create(context) {
    return {
      Literal(node) {
        if (typeof node.value === 'string') judgeText(context, node, node.value);
      },
      TemplateLiteral(node) {
        judgeText(context, node, templateText(node));
      },
      CallExpression(node) {
        if (calleeProperty(node) === 'insert' && logTableOf(node.arguments[0])) {
          context.report({ node, message: INSERT_MESSAGE });
          return;
        }
        if (
          (node.callee.type === 'Identifier' &&
            node.callee.name === 'max' &&
            columnOf(node.arguments[0]) === 'doc_updates.seq') ||
          readsNewestLogSeq(node)
        ) {
          context.report({ node, message: HEAD_MESSAGE });
        }
      },
      ImportDeclaration(node) {
        const source = node.source.value;
        if (typeof source !== 'string' || !importsPayloads(context, source)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type !== 'ImportSpecifier') continue;
          const imported =
            specifier.imported.type === 'Identifier'
              ? specifier.imported.name
              : specifier.imported.value;
          if (INSERT_PRIMITIVES.has(imported)) {
            context.report({ node: specifier, message: PRIMITIVE_MESSAGE });
          }
        }
      },
    };
  },
};

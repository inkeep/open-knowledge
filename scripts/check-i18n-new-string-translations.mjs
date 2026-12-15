import { CONTEXT_SEPARATOR } from '../packages/app/scripts/lingui-message-origins.mjs';

export const SOURCE_LOCALE = 'en';
const LOCALES_TS = 'packages/core/src/i18n/locales.ts';

export function readSupportedLocales(source) {
  const block = /export const SUPPORTED_LOCALES\s*=\s*\[([\s\S]*?)\]/.exec(source);
  if (!block) {
    throw new Error(`Could not find a SUPPORTED_LOCALES array in ${LOCALES_TS}`);
  }
  const tags = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  if (tags.length === 0) {
    throw new Error(`SUPPORTED_LOCALES in ${LOCALES_TS} parsed as empty`);
  }
  return tags;
}

function unquotePoString(literal) {
  return literal
    .slice(1, -1)
    .replace(/\\(.)/g, (_, ch) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch));
}

export function parsePoCatalog(text) {
  const entries = new Map();
  let field = null;
  let msgid = null;
  let msgstr = null;
  let msgctxt = null;

  const flush = () => {
    if (msgid) {
      entries.set(msgctxt ? `${msgctxt}${CONTEXT_SEPARATOR}${msgid}` : msgid, msgstr ?? '');
    }
    field = null;
    msgid = null;
    msgstr = null;
    msgctxt = null;
  };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith('#')) continue;

    const ctxtLine = /^msgctxt\s+(".*")$/.exec(line);
    const idLine = /^msgid\s+(".*")$/.exec(line);
    const strLine = /^msgstr\s+(".*")$/.exec(line);
    const continuation = /^(".*")$/.exec(line);
    if (ctxtLine) {
      msgctxt = unquotePoString(ctxtLine[1]);
      field = 'msgctxt';
    } else if (idLine) {
      msgid = unquotePoString(idLine[1]);
      field = 'msgid';
    } else if (strLine) {
      msgstr = unquotePoString(strLine[1]);
      field = 'msgstr';
    } else if (continuation) {
      const chunk = unquotePoString(continuation[1]);
      if (field === 'msgctxt') msgctxt += chunk;
      else if (field === 'msgid') msgid += chunk;
      else if (field === 'msgstr') msgstr = (msgstr ?? '') + chunk;
    } else {
      field = null;
    }
  }
  flush();
  return entries;
}

export function pluralSelectorsIn(icu) {
  const found = new Set();
  for (const match of icu.matchAll(/,\s*plural\s*,/g)) {
    let depth = 0;
    let token = '';
    for (let i = match.index + match[0].length; i < icu.length; i++) {
      const ch = icu[i];
      if (ch === '{') {
        if (depth === 0) {
          const selector = token.trim().split(/\s+/).pop();
          if (selector) found.add(selector);
          token = '';
        }
        depth++;
      } else if (ch === '}') {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0) {
        token += ch;
      }
    }
  }
  return found;
}

export function requiredPluralCategories(locale) {
  return new Intl.PluralRules(locale).resolvedOptions().pluralCategories;
}

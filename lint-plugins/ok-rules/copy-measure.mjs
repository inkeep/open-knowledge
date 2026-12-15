export const FIELD_DESCRIPTION_WORDS = 10;
export const TOOLTIP_SENTENCES = 2;

const PLACEHOLDER = '0';
const BRANCHING_FORMATS = new Set(['plural', 'select', 'selectordinal']);
const NUMBERED_FORMATS = new Set(['plural', 'selectordinal']);
const LINGUI_TAG = /<\/?\d+\s*\/?>/g;
const WORD = /[\p{L}\p{N}]/u;
const SENTENCE_END = /[.!?…]+["'”’)\]]*$/;
const ABBREVIATIONS = new Set(['e.g.', 'i.e.', 'etc.', 'vs.']);

function closingBrace(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function splitTopLevel(text, limit) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length && parts.length < limit - 1; index += 1) {
    if (text[index] === '{') depth += 1;
    else if (text[index] === '}') depth -= 1;
    else if (text[index] === ',' && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function otherBranch(options) {
  let index = 0;
  while (index < options.length) {
    const open = options.indexOf('{', index);
    if (open === -1) return null;
    const close = closingBrace(options, open);
    if (close === -1) return null;
    const selector = options.slice(index, open).trim().split(/\s+/).pop();
    if (selector === 'other') return options.slice(open + 1, close);
    index = close + 1;
  }
  return null;
}

function flattenArgument(inner, inPlural) {
  const [, format, options] = splitTopLevel(inner, 3).map((part) => part.trim());
  if (!BRANCHING_FORMATS.has(format) || options === undefined) return PLACEHOLDER;
  const branch = otherBranch(options);
  if (branch === null) return PLACEHOLDER;
  return flatten(branch, inPlural || NUMBERED_FORMATS.has(format));
}

function flatten(text, inPlural) {
  let out = '';
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === '{') {
      const close = closingBrace(text, index);
      if (close === -1) {
        out += text.slice(index);
        break;
      }
      out += flattenArgument(text.slice(index + 1, close), inPlural);
      index = close + 1;
      continue;
    }
    out += char === '#' && inPlural ? PLACEHOLDER : char;
    index += 1;
  }
  return out;
}

function closesSentence(token) {
  if (!SENTENCE_END.test(token)) return false;
  const bare = token.replace(/^[("'“‘[]+/, '').toLowerCase();
  return !ABBREVIATIONS.has(bare);
}

function countSentences(tokens) {
  let sentences = 0;
  let open = false;
  for (const token of tokens) {
    if (WORD.test(token)) open = true;
    if (open && closesSentence(token)) {
      sentences += 1;
      open = false;
    }
  }
  return open ? sentences + 1 : sentences;
}

export function measureMessage(text) {
  const plain = flatten(text, false).replace(LINGUI_TAG, '');
  const tokens = plain.split(/\s+/).filter((token) => token !== '');
  const trimmed = plain.trim();
  return {
    words: tokens.filter((token) => WORD.test(token)).length,
    sentences: countSentences(tokens),
    endsWithPeriod: trimmed.endsWith('.') && !trimmed.endsWith('..'),
  };
}

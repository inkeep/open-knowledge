import { numberedCitations } from './former-precedent-numbers.mjs';

const NAME = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const SECTION_RE = /^##\s+\S/;
const LIST_MARKER_RE = /^(?:[-*+]|\d+[.)])\s/;
const ENTRY_RE = new RegExp(
  `^- (?:\\[\`(${NAME})\`\\]\\(precedents/(${NAME})\\.md\\)|\`(${NAME})\`): (\\S.*?)` +
    `(?: Sub-rules: ((?:\`${NAME}\`, )*\`${NAME}\`)\\.)?$`,
);
const SUB_RULE_NAME_RE = new RegExp(`\`(${NAME})\``, 'g');
const NAMED_CITATION_RE = new RegExp(
  `\\bprecedent\\s+#(${NAME})(?:\\(([^()\\n]*)\\))?([\\w(-][\\w(),-]*)?`,
  'gi',
);

export class PrecedentManifestError extends Error {
  constructor(message, { source, key }) {
    super(`${source}${key ? ` (${key})` : ''}: ${message}`);
    this.name = 'PrecedentManifestError';
    this.source = source;
    this.key = key;
  }
}

export function diagnosePrecedentRegistry(load) {
  try {
    return { status: 'ok', registry: load() };
  } catch (error) {
    if (!(error instanceof PrecedentManifestError)) throw error;
    return {
      status: 'unreadable',
      source: error.source,
      key: error.key,
      message: `precedent-registry: UNREADABLE. ${error.message}`,
    };
  }
}

function readEntry(line, lineNumber, problems) {
  const match = ENTRY_RE.exec(line);
  if (match === null) {
    problems.push({
      kind: 'unreadable-entry',
      line: lineNumber,
      detail:
        `line ${lineNumber} is a list item but not a precedent line ` +
        '("- [`<name>`](precedents/<name>.md): <rule>" here, "- `<name>`: <rule>" in the public copy, ' +
        'with " Sub-rules: `<name>`, ...." at the end when it has any)',
    });
    return null;
  }
  const [, linkedName, linkTarget, bareName, title, subRuleList] = match;
  const name = linkedName ?? bareName;
  if (linkedName !== undefined && linkTarget !== linkedName) {
    problems.push({
      kind: 'link-mismatch',
      line: lineNumber,
      detail: `line ${lineNumber} names \`${linkedName}\` but links precedents/${linkTarget}.md`,
    });
  }
  const subRules = subRuleList
    ? [...subRuleList.matchAll(SUB_RULE_NAME_RE)].map((sub) => sub[1])
    : [];
  const repeated = subRules.filter((sub, index) => subRules.indexOf(sub) !== index);
  if (repeated.length > 0) {
    problems.push({
      kind: 'duplicate-sub-rule',
      line: lineNumber,
      detail: `line ${lineNumber} lists the sub-rule \`${repeated[0]}\` of \`${name}\` twice`,
    });
  }
  return { name, title, subRules, line: lineNumber };
}

export function parsePrecedentList(markdown) {
  const sections = [];
  const problems = [];
  const seen = new Map();
  let section = null;
  markdown.split(/\r?\n/).forEach((line, index) => {
    const lineNumber = index + 1;
    if (SECTION_RE.test(line)) {
      section = { heading: line, entries: [] };
      sections.push(section);
      return;
    }
    if (section === null || !LIST_MARKER_RE.test(line)) return;
    const entry = readEntry(line, lineNumber, problems);
    if (entry === null) return;
    const already = seen.get(entry.name);
    if (already !== undefined) {
      problems.push({
        kind: 'duplicate',
        line: lineNumber,
        detail: `\`${entry.name}\` is listed twice, at line ${already} and line ${lineNumber}`,
      });
      return;
    }
    seen.set(entry.name, lineNumber);
    section.entries.push(entry);
  });
  return { sections, problems };
}

export function precedentListFrom(markdown, source) {
  const { sections, problems } = parsePrecedentList(markdown);
  if (problems.length > 0) {
    throw new PrecedentManifestError(
      'is not a precedent list the lint can judge citations against:\n' +
        `${problems.map((problem) => `  - ${problem.detail}`).join('\n')}`,
      { source },
    );
  }
  if (sections.every((entries) => entries.entries.length === 0)) {
    throw new PrecedentManifestError(
      'lists no precedents. Refusing to judge citations against an empty list, which would ' +
        'refuse every `precedent #<name>` citation. Check the file for conflict markers or ' +
        'lines that lost their precedent-line shape ("- [`<name>`](precedents/<name>.md): <rule>" ' +
        'here, "- `<name>`: <rule>" in the public copy).',
      { source },
    );
  }
  return sections;
}

export function precedentEntriesFrom(markdown, source) {
  return precedentListFrom(markdown, source).flatMap((section) => section.entries);
}

export class PrecedentRegistry {
  #subRules;

  constructor(entries = []) {
    this.#subRules = new Map(entries.map((entry) => [entry.name, new Set(entry.subRules)]));
  }

  has(name) {
    return this.#subRules.has(name);
  }

  hasSubRule(name, subRule) {
    return this.#subRules.get(name)?.has(subRule) ?? false;
  }

  subRulesOf(name) {
    return [...(this.#subRules.get(name) ?? [])];
  }

  get size() {
    return this.#subRules.size;
  }

  [Symbol.iterator]() {
    return this.#subRules.keys();
  }
}

export class UnvalidatedPrecedentRegistry extends PrecedentRegistry {
  has() {
    return true;
  }

  hasSubRule() {
    return true;
  }
}

function namedCitations(commentText) {
  return [...commentText.matchAll(NAMED_CITATION_RE)].map((match) => {
    const [whole, name, subRuleList, runOn] = match;
    const malformed = runOn !== undefined;
    return {
      index: match.index,
      cited: whole.slice(whole.indexOf('#') + 1),
      name: malformed ? null : name,
      subRules:
        malformed || subRuleList === undefined ? [] : subRuleList.split(',').map((s) => s.trim()),
      malformed,
    };
  });
}

export function citedPrecedents(commentText) {
  return [...namedCitations(commentText), ...numberedCitations(commentText)]
    .sort((a, b) => a.index - b.index)
    .map(({ cited, name, subRules, malformed = false }) => ({ cited, name, subRules, malformed }));
}

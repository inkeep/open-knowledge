import type { AdvisoryWarning, BrokenLinkReason } from '@inkeep/openknowledge-core';

export type AdvisorySpelling = 'published' | 'legacy';

type SpellingPairs = readonly (readonly [published: string, legacy: string])[];

const WARNING_KIND_SPELLINGS = [
  ['content_divergence', 'content-divergence'],
  ['disk_edit_reconciled', 'disk-edit-reconciled'],
  ['link_check_deferred', 'link-check-deferred'],
  ['lint_violation', 'lint-violation'],
  ['mermaid_parse_error', 'mermaid-parse-error'],
  ['not_applicable_filter', 'not-applicable-filter'],
] as const satisfies readonly (readonly [AdvisoryWarning['kind'], string])[];

const LINK_REASON_SPELLINGS = [
  ['no_such_document', 'no-such-doc'],
  ['no_such_asset', 'no-such-file'],
] as const satisfies readonly (readonly [BrokenLinkReason, string])[];

interface SpellingTables {
  readonly kinds: ReadonlyMap<string, string>;
  readonly reasons: ReadonlyMap<string, string>;
}

function spellingTable(pairs: SpellingPairs, to: AdvisorySpelling): ReadonlyMap<string, string> {
  return new Map(
    pairs.map(([published, legacy]) =>
      to === 'published' ? [legacy, published] : [published, legacy],
    ),
  );
}

const TABLES: Readonly<Record<AdvisorySpelling, SpellingTables>> = {
  published: {
    kinds: spellingTable(WARNING_KIND_SPELLINGS, 'published'),
    reasons: spellingTable(LINK_REASON_SPELLINGS, 'published'),
  },
  legacy: {
    kinds: spellingTable(WARNING_KIND_SPELLINGS, 'legacy'),
    reasons: spellingTable(LINK_REASON_SPELLINGS, 'legacy'),
  },
};

type Entry = Record<string, unknown>;

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function respelled(entry: Entry, key: string, table: ReadonlyMap<string, string>): Entry {
  const value = entry[key];
  const spelled = typeof value === 'string' ? table.get(value) : undefined;
  return spelled === undefined ? entry : { ...entry, [key]: spelled };
}

function withField(entry: Entry, key: string, spell: (value: unknown) => unknown): Entry {
  if (!Object.hasOwn(entry, key)) return entry;
  const value = entry[key];
  const spelled = spell(value);
  return spelled === value ? entry : { ...entry, [key]: spelled };
}

function eachEntry(list: unknown, spell: (entry: Entry) => Entry): unknown {
  if (!Array.isArray(list)) return list;
  const spelled = list.map((entry: unknown) => (isEntry(entry) ? spell(entry) : entry));
  return spelled.some((entry, index) => entry !== list[index]) ? spelled : list;
}

function spelledEvidence(evidence: unknown, tables: SpellingTables): unknown {
  return isEntry(evidence) ? respelled(evidence, 'reason', tables.reasons) : evidence;
}

function spelledWarning(warning: Entry, tables: SpellingTables): Entry {
  return withField(respelled(warning, 'kind', tables.kinds), 'localTarget', (evidence) =>
    spelledEvidence(evidence, tables),
  );
}

function spelledBrokenLink(link: Entry, tables: SpellingTables): Entry {
  return withField(respelled(link, 'reason', tables.reasons), 'localTarget', (evidence) =>
    spelledEvidence(evidence, tables),
  );
}

type AdvisoryList = 'warnings' | 'brokenLinks' | 'assets';

const LIST_ENTRY_SPELLING: Readonly<
  Record<AdvisoryList, (entry: Entry, tables: SpellingTables) => Entry>
> = {
  warnings: spelledWarning,
  brokenLinks: spelledBrokenLink,
  assets: (target, tables) => respelled(target, 'reason', tables.reasons),
};

export interface AdvisoryListPath {
  readonly through: readonly string[];
  readonly list: AdvisoryList;
}

function spelledAt(
  value: unknown,
  through: readonly string[],
  list: AdvisoryList,
  tables: SpellingTables,
): unknown {
  if (Array.isArray(value))
    return eachEntry(value, (entry) => spelledEntryAt(entry, through, list, tables));
  return isEntry(value) ? spelledEntryAt(value, through, list, tables) : value;
}

function spelledEntryAt(
  entry: Entry,
  through: readonly string[],
  list: AdvisoryList,
  tables: SpellingTables,
): Entry {
  const [field, ...rest] = through;
  if (field !== undefined)
    return withField(entry, field, (child) => spelledAt(child, rest, list, tables));
  return withField(entry, list, (entries) =>
    eachEntry(entries, (listed) => LIST_ENTRY_SPELLING[list](listed, tables)),
  );
}

export function withAdvisorySpelling<T>(
  value: T,
  paths: readonly AdvisoryListPath[],
  to: AdvisorySpelling,
): T {
  return paths.reduce<unknown>(
    (spelled, { through, list }) => spelledAt(spelled, through, list, TABLES[to]),
    value,
  ) as T;
}

const DOCUMENT_ADVISORY_LISTS: readonly AdvisoryListPath[] = [
  { through: [], list: 'warnings' },
  { through: [], list: 'brokenLinks' },
];

export const TOOL_ADVISORY_LISTS: Readonly<Record<string, readonly AdvisoryListPath[]>> = {
  exec: [
    { through: ['advisories'], list: 'warnings' },
    { through: ['advisories'], list: 'brokenLinks' },
  ],
  history: [{ through: [], list: 'warnings' }],
  links: [{ through: [], list: 'assets' }],
  properties: DOCUMENT_ADVISORY_LISTS,
  shared_with_me: DOCUMENT_ADVISORY_LISTS,
  versions: [{ through: [], list: 'warnings' }],
};

export const RUNNER_REPORT_ADVISORIES: readonly AdvisoryListPath[] = [
  { through: ['writes', 'advisories'], list: 'warnings' },
  { through: ['writes', 'advisories'], list: 'brokenLinks' },
  { through: ['reads', 'lint', 'advisories'], list: 'warnings' },
  { through: ['reads', 'lint', 'advisories'], list: 'brokenLinks' },
];

export const MOVES_REPORT_ADVISORIES: readonly AdvisoryListPath[] = [
  { through: ['advisories'], list: 'warnings' },
  { through: ['advisories'], list: 'brokenLinks' },
];

export function publishedToolAdvisories(tool: string, payload: unknown): unknown {
  const paths = Object.hasOwn(TOOL_ADVISORY_LISTS, tool) ? TOOL_ADVISORY_LISTS[tool] : undefined;
  return paths === undefined ? payload : withAdvisorySpelling(payload, paths, 'published');
}

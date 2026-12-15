export const SEARCH_BUDGET_REASONS = ['work_cap', 'terms', 'length', 'fuzzy', 'sql_size'] as const;

export type SearchBudgetReason = (typeof SEARCH_BUDGET_REASONS)[number];

export const SEARCH_UNAVAILABLE_REASONS = [
  'index_building',
  'transient',
  'index_paused',
  'disabled',
] as const;

export type SearchUnavailableReason = (typeof SEARCH_UNAVAILABLE_REASONS)[number];

export function isSearchBudgetReason(reason: string): reason is SearchBudgetReason {
  return (SEARCH_BUDGET_REASONS as readonly string[]).includes(reason);
}

const TOO_LONG =
  'Search query is too long or too complex to check. Use fewer or more specific words.';

const REFUSAL_MESSAGES = {
  work_cap:
    'Search query matches too much of the brain to check. Search for whole words, or use fewer word fragments or fewer excluded terms.',
  terms: TOO_LONG,
  length: TOO_LONG,
  fuzzy: TOO_LONG,
  sql_size: TOO_LONG,
} as const satisfies Record<SearchBudgetReason, string>;

const UNNAMED_REFUSAL =
  'Search query is too costly to check. Search for whole words, or use fewer words, word fragments or excluded terms.';

export class SearchRefusedError extends Error {
  readonly reason: SearchBudgetReason | undefined;

  constructor(reason: SearchBudgetReason | undefined) {
    super(reason === undefined ? UNNAMED_REFUSAL : REFUSAL_MESSAGES[reason]);
    this.name = 'SearchRefusedError';
    this.reason = reason;
  }
}

export class SearchIndexBuildingError extends Error {
  constructor() {
    super('Project search index is building');
    this.name = 'SearchIndexBuildingError';
  }
}

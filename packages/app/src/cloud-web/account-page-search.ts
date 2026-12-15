export interface AccountPageSearch {
  readonly colorThemes?: 'open';
}

export const COLOR_THEMES_OPEN_SEARCH = {
  colorThemes: 'open',
} as const satisfies AccountPageSearch;

export function accountPageSearch(search: Record<string, unknown>): AccountPageSearch {
  return search.colorThemes === 'open' ? COLOR_THEMES_OPEN_SEARCH : {};
}

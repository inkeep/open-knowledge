export const BRAIN_SETTINGS_SEARCH_KEY = 'settings';

export interface BrainSettingsSearch {
  readonly settings?: string;
}

interface Address {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export function brainSettingsSearch(search: Record<string, unknown>): BrainSettingsSearch {
  const section = search[BRAIN_SETTINGS_SEARCH_KEY];
  return typeof section === 'string' && section !== '' ? { settings: section } : {};
}

function otherSearchParts(search: string): string[] {
  const body = search.startsWith('?') ? search.slice(1) : search;
  if (body === '') return [];
  return body.split('&').filter((part) => part.split('=', 1)[0] !== BRAIN_SETTINGS_SEARCH_KEY);
}

function joinedSearch(parts: readonly string[]): string {
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

export function searchWithoutBrainSettings(search: string): string {
  return joinedSearch(otherSearchParts(search));
}

export function brainSettingsHref(address: Address, section: string | null): string {
  const parts = otherSearchParts(address.search);
  const search = joinedSearch(
    section === null
      ? parts
      : [...parts, `${BRAIN_SETTINGS_SEARCH_KEY}=${encodeURIComponent(section)}`],
  );
  return `${address.pathname}${search}${address.hash}`;
}

export function brainSettingsSectionOf(search: string): string | null {
  const values = new URLSearchParams(search).getAll(BRAIN_SETTINGS_SEARCH_KEY);
  const [section] = values;
  return values.length === 1 && section !== undefined && section !== '' ? section : null;
}

export function carryBrainSettings(address: string, fromSearch: string): string {
  const section = brainSettingsSectionOf(fromSearch);
  if (section === null) return address;
  const url = new URL(address, 'https://brain.invalid');
  return brainSettingsHref({ pathname: url.pathname, search: url.search, hash: url.hash }, section);
}

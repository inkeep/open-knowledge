import { useDebouncedValue } from '@/hooks/use-debounced-value';
import {
  encodeBrainsSearchInput,
  PALETTE_BRAINS_SEARCH_DEBOUNCE_MS,
  type PaletteBrainScope,
  settledBrainsSearchText,
} from './command-palette-filters.ts';

export function useSettledBrainsSearch(
  scope: PaletteBrainScope,
  text: string,
): { readonly query: string; readonly stale: boolean } {
  const input = encodeBrainsSearchInput(scope, text);
  const settled = useDebouncedValue(input, PALETTE_BRAINS_SEARCH_DEBOUNCE_MS);
  return { query: settledBrainsSearchText(settled, input), stale: settled !== input };
}

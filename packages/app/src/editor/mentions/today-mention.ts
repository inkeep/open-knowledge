import { localIsoDate } from '@inkeep/openknowledge-core/utils/local-iso-date';
import { t } from '@lingui/core/macro';
import type { MentionSuggestion } from './mention-discovery';

export type EditorMentionSuggestion =
  | MentionSuggestion
  | { kind: 'date'; label: string; text: string };

const TODAY_KEYWORD = 'today';

export function withTodaySuggestion(
  suggestions: MentionSuggestion[],
  query: string,
): EditorMentionSuggestion[] {
  const label = t`Today`;
  const typed = query.toLocaleLowerCase();
  const named = TODAY_KEYWORD.startsWith(typed) || label.toLocaleLowerCase().startsWith(typed);
  if (typed === '' || !named) return suggestions;
  const firstFile = suggestions.findIndex((suggestion) => suggestion.kind === 'file');
  const at = firstFile === -1 ? suggestions.length : firstFile;
  return [
    ...suggestions.slice(0, at),
    { kind: 'date', label, text: localIsoDate() },
    ...suggestions.slice(at),
  ];
}

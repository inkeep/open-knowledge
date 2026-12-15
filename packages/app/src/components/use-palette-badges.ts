import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { useState } from 'react';
import {
  brainPickQuery,
  type PaletteBrainScope,
  type PaletteQueryParts,
  TAG_QUERY_PREFIX,
} from './command-palette-filters.ts';
import { MENTION_QUERY_PREFIX, mentionPersonQuery } from './command-palette-mention-search.ts';
import { usePaletteBadgeUndo } from './use-palette-badge-undo.ts';

interface RemovedBadges {
  readonly query: string;
  readonly scope: PaletteBrainScope | null;
  readonly tag: string | null;
  readonly person: CommentMentionCandidate | null;
  readonly plainText: boolean;
}

export function usePaletteBadges(
  open: boolean,
  query: string,
  setQuery: (query: string) => void,
  historyKey: string | null = null,
) {
  const [chosenScope, setScope] = useState<PaletteBrainScope | null>(null);
  const [chosenTag, setChosenTag] = useState<string | null>(null);
  const [pickedPerson, setPickedPerson] = useState<CommentMentionCandidate | null>(null);
  const [plainText, setPlainText] = useState(false);
  const badgeUndo = usePaletteBadgeUndo(`${open}:${historyKey ?? ''}`, (removed: RemovedBadges) => {
    setQuery(removed.query);
    setScope(removed.scope);
    setChosenTag(removed.tag);
    setPickedPerson(removed.person);
    setPlainText(removed.plainText);
  });
  const clearPicks = () => {
    setChosenTag(null);
    setPickedPerson(null);
    setPlainText(false);
  };
  const clearQueryBadges = (next: string) => {
    clearPicks();
    setQuery(next);
  };
  const reset = () => {
    setScope(null);
    clearPicks();
  };
  const startQueryFilter = (next: string) => {
    badgeUndo.forget();
    clearQueryBadges(next);
  };
  const pickScope = (scope: PaletteBrainScope) => {
    badgeUndo.forget();
    setScope(scope);
  };
  const pickTag = (tagName: string) => {
    badgeUndo.forget();
    setChosenTag(tagName);
    setQuery(`${TAG_QUERY_PREFIX}${tagName}`);
  };
  const pickPerson = (person: CommentMentionCandidate) => {
    badgeUndo.forget();
    setPickedPerson(person);
    setQuery(`${MENTION_QUERY_PREFIX}${mentionPersonQuery(person)}`);
  };

  const actions = (queryParts: PaletteQueryParts, scope: PaletteBrainScope, brainPick: boolean) => {
    const picking = brainPick && scope.kind === 'picking';
    const rememberBadges = () =>
      badgeUndo.remember({
        query,
        scope: chosenScope,
        tag: chosenTag,
        person: pickedPerson,
        plainText,
      });
    const dropQueryBadge = () => {
      clearQueryBadges(queryParts.text);
      setPlainText(queryParts.text !== '');
    };
    const removeQueryBadge = () => {
      rememberBadges();
      dropQueryBadge();
    };
    const searchEveryBrain = () => {
      rememberBadges();
      setScope({ kind: 'all' });
      if (picking) setQuery('');
      else if (queryParts.badge !== null) dropQueryBadge();
    };
    return {
      changeText: (text: string) => {
        badgeUndo.forget();
        const brainQuery =
          brainPick && !picking && !plainText && queryParts.badge === null
            ? brainPickQuery(text)
            : null;
        if (brainQuery !== null) {
          setScope({ kind: 'picking' });
          setQuery(brainQuery);
          return;
        }
        if (text === '') setPlainText(false);
        setQuery(`${queryParts.prefix}${text}`);
      },
      removeQueryBadge,
      searchEveryBrain,
      removeLastBadge: (): boolean => {
        if (queryParts.badge !== null) {
          removeQueryBadge();
          return true;
        }
        if (!brainPick || scope.kind === 'all') return false;
        searchEveryBrain();
        return true;
      },
    };
  };

  return {
    chosenScope,
    pickScope,
    chosenTag,
    pickTag,
    pickedMention: pickedPerson === null ? null : mentionPersonQuery(pickedPerson),
    pickedPerson,
    pickPerson,
    plainText,
    reset,
    startQueryFilter,
    undoRemoval: badgeUndo.undo,
    actions,
  };
}

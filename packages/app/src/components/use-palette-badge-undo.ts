import { type KeyboardEvent, useEffect, useRef } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { matchesPrimaryModifier } from '@/lib/keyboard-shortcuts';

function isUndoKey(event: KeyboardEvent<HTMLInputElement>): boolean {
  return (
    event.key.toLowerCase() === 'z' &&
    matchesPrimaryModifier(event) &&
    !event.shiftKey &&
    !event.altKey &&
    !isImeCompositionKey(event)
  );
}

export function usePaletteBadgeUndo<Badges>(
  historyKey: string,
  restore: (badges: Badges) => void,
): {
  readonly remember: (badges: Badges) => void;
  readonly forget: () => void;
  readonly undo: (event: KeyboardEvent<HTMLInputElement>) => void;
} {
  const history = useRef<{ key: string; removals: Badges[] }>({ key: historyKey, removals: [] });
  const forget = () => {
    history.current = { key: historyKey, removals: [] };
  };
  useEffect(forget, [historyKey]);
  const removals = (): Badges[] => {
    if (history.current.key !== historyKey) forget();
    return history.current.removals;
  };
  return {
    remember: (badges) => {
      removals().push(badges);
    },
    forget,
    undo: (event) => {
      if (!isUndoKey(event)) return;
      const last = removals().pop();
      if (last === undefined) return;
      event.preventDefault();
      restore(last);
    },
  };
}

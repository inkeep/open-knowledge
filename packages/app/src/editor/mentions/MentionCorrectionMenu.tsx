import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { useLingui } from '@lingui/react/macro';
import { UserRound } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Input } from '@/components/ui/input';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';
import {
  getCachedMentionPeople,
  loadMentionPeople,
  mentionPersonMatches,
} from './mention-discovery';

const SHOWN_PEOPLE = 8;

export function MentionCorrectionMenu({
  onChoose,
  onClose,
}: {
  onChoose: (userId: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const listId = useId();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const [people, setPeople] = useState<readonly CommentMentionCandidate[]>(getCachedMentionPeople);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    let current = true;
    loadMentionPeople().then(
      (loaded) => {
        if (!current) return;
        setPeople(loaded);
        setState('ready');
      },
      () => {
        if (current) setState('error');
      },
    );
    return () => {
      current = false;
    };
  }, []);
  const matches = people
    .filter((person) => mentionPersonMatches(person, query))
    .slice(0, SHOWN_PEOPLE);
  const highlighted = Math.min(selected, Math.max(0, matches.length - 1));
  const status =
    matches.length > 0
      ? ''
      : state === 'loading'
        ? t`Loading...`
        : state === 'error'
          ? t`Unable to load people`
          : t`No matches`;
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current
      ?.querySelectorAll('[role="option"]')
      .item(highlighted)
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlighted]);
  const optionId = (index: number) => `${listId}-${index}`;
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeCompositionKey(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length === 0) return;
      setSelected(
        (highlighted + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length,
      );
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const person = matches[highlighted];
      if (person) onChoose(person.userId);
    }
  };
  return (
    <div
      role="dialog"
      data-state="open"
      onMouseDown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
      }}
      aria-label={t`Choose who this mention is for`}
      className="flex w-80 max-w-[90vw] flex-col gap-1 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
    >
      <p className="px-2 pt-1.5 text-xs text-muted-foreground">
        {t`We don't know who this mention is for. Choose a person to fix it.`}
      </p>
      <Input
        role="combobox"
        aria-expanded="true"
        aria-controls={listId}
        aria-activedescendant={matches.length > 0 ? optionId(highlighted) : undefined}
        aria-label={t`Search people`}
        placeholder={t`Search people`}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelected(0);
          list.current?.scrollTo({ top: 0 });
        }}
        onKeyDown={onKeyDown}
      />
      <div
        ref={list}
        id={listId}
        role="listbox"
        aria-label={t`People`}
        className="subtle-scrollbar max-h-64 overflow-y-auto"
      >
        {matches.map((person, index) => (
          <Button
            key={person.userId}
            id={optionId(index)}
            variant="ghost"
            role="option"
            tabIndex={-1}
            aria-selected={index === highlighted}
            data-selected={index === highlighted}
            className={cn(
              'h-auto w-full justify-start gap-2 px-2 py-1.5 text-left',
              index === highlighted && 'bg-accent',
              LIST_ITEM_HIGHLIGHT_CLASSES,
            )}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onChoose(person.userId)}
          >
            <UserRound data-icon="inline-start" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{person.displayName}</span>
              {hasDistinctPersonDetail(person.displayName, person.email) ? (
                <span className="truncate text-xs text-muted-foreground">{person.email}</span>
              ) : null}
            </span>
          </Button>
        ))}
      </div>
      <p role="status" className={cn('px-2 py-1.5 text-sm', status === '' && 'sr-only')}>
        {status}
      </p>
    </div>
  );
}

import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useId, useRef, useState } from 'react';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import { Input } from '@/components/ui/input';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { isImeCompositionKey, isNativeImeCompositionKey } from '@/lib/ime-composition';
import { cn } from '@/lib/utils';

export interface Suggestion {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

interface SuggestionInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  suggestionsFor: (query: string) => readonly Suggestion[];
  acceptsText?: (text: string) => boolean;
  valueOfText?: (text: string) => string | undefined;
  listLabel: string;
  emptyMessageFor?: (query: string) => string | undefined;
  hasChoices?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  dataPropAutofocus?: string;
  className?: string;
  onSubmit?: () => void;
}

export type SuggestionFieldProps = Omit<
  SuggestionInputProps,
  'suggestionsFor' | 'acceptsText' | 'valueOfText' | 'listLabel' | 'emptyMessageFor' | 'hasChoices'
>;

const MAX_SUGGESTIONS = 50;
export const SUGGESTIONS_SOUGHT = MAX_SUGGESTIONS + 1;

const NO_SUGGESTIONS: readonly Suggestion[] = [];
const NO_HIGHLIGHT = -1;

function steppedHighlight(from: number, step: 1 | -1, count: number): number {
  if (from === NO_HIGHLIGHT) return step === 1 ? 0 : count - 1;
  return (from + step + count) % count;
}

function optionIdAt(listboxId: string, index: number): string {
  return `${listboxId}-opt-${index}`;
}

interface SuggestionListProps {
  id: string;
  label: string;
  suggestions: readonly Suggestion[];
  highlight: number;
  hasMore: boolean;
  onHighlight: (item: Suggestion) => void;
  onSelect: (item: Suggestion) => void;
}

function SuggestionList({
  id,
  label,
  suggestions,
  highlight,
  hasMore,
  onHighlight,
  onSelect,
}: SuggestionListProps): ReactNode {
  return (
    <>
      <div
        id={id}
        role="listbox"
        aria-label={label}
        className="subtle-scrollbar flex max-h-64 flex-col gap-px overflow-y-auto overscroll-contain"
      >
        {suggestions.map((item, idx) => {
          const isHighlighted = idx === highlight;
          return (
            <button
              key={item.value}
              id={optionIdAt(id, idx)}
              type="button"
              role="option"
              aria-selected={isHighlighted}
              data-testid="suggestion-option"
              data-highlighted={isHighlighted ? '' : undefined}
              className={cn(
                'flex w-full shrink-0 flex-col items-start gap-0.5 rounded-sm px-2 py-1 text-left text-xs wrap-anywhere',
                'transition-colors',
                isHighlighted ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/50',
                LIST_ITEM_HIGHLIGHT_CLASSES,
              )}
              onMouseMove={() => onHighlight(item)}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
            >
              <span className="font-medium">{item.label}</span>
              {item.detail !== undefined && (
                <span
                  className={isHighlighted ? 'text-accent-foreground/70' : 'text-muted-foreground'}
                >
                  {item.detail}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {hasMore && (
        <p className="px-2 pt-1 text-xs text-muted-foreground">
          <Trans>Type to find more.</Trans>
        </p>
      )}
    </>
  );
}

export function SuggestionInput({
  id,
  value,
  onChange,
  suggestionsFor,
  acceptsText,
  listLabel,
  emptyMessageFor,
  hasChoices = true,
  valueOfText,
  placeholder,
  autoFocus,
  ariaInvalid,
  ariaDescribedBy,
  dataPropAutofocus,
  className,
  onSubmit,
}: SuggestionInputProps): ReactNode {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState<string | null>(null);
  const [moved, setMoved] = useState<string | null>(null);

  const query = typed ?? '';
  const found = open ? suggestionsFor(query) : NO_SUGGESTIONS;
  const typedValues =
    typed === null
      ? []
      : [typed, typed.trim(), valueOfText?.(typed)].filter((text) => text !== undefined);
  const named = typedValues
    .map((text) => found.find((item) => item.value === text))
    .find((item) => item !== undefined);
  const kept = new Set(
    [named, found.find((item) => item.value === moved)].filter((item) => item !== undefined),
  );
  const shown = new Set([
    ...kept,
    ...found.filter((item) => !kept.has(item)).slice(0, MAX_SUGGESTIONS - kept.size),
  ]);
  const suggestions = found.filter((item) => shown.has(item));

  const indexOfValue = (items: readonly Suggestion[], sought: string): number =>
    items.findIndex((item) => item.value === sought);

  const firstHighlight = (items: readonly Suggestion[]): number => {
    if (items.length === 0) return NO_HIGHLIGHT;
    if (typed !== null) {
      if (typed.trim() === '') return NO_HIGHLIGHT;
      const named = typedValues.map((text) => indexOfValue(items, text));
      return named.find((index) => index !== NO_HIGHLIGHT) ?? 0;
    }
    const current = indexOfValue(items, value);
    if (current === NO_HIGHLIGHT && value === '') return 0;
    return current;
  };
  const highlight = moved === null ? firstHighlight(suggestions) : indexOfValue(suggestions, moved);

  const choiceGone = open && moved !== null && highlight === NO_HIGHLIGHT;
  const emptyMessage = open && suggestions.length === 0 ? emptyMessageFor?.(query) : undefined;
  const messages = [
    choiceGone ? t`The chosen item is no longer in the list.` : undefined,
    emptyMessage,
  ].filter((message) => message !== undefined);

  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);

  const listOpen = suggestions.length > 0;
  const popupOpen = listOpen || messages.length > 0;
  const activeOptionId =
    listOpen && highlight !== NO_HIGHLIGHT ? optionIdAt(listboxId, highlight) : undefined;

  useEffect(() => {
    if (activeOptionId === undefined) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeOptionId]);

  useEffect(() => {
    const input = inputRef.current;
    if (!popupOpen || input === null) return;
    const closeSuggestions = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.target !== input) return;
      if (isNativeImeCompositionKey(event)) {
        event.stopPropagation();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setMoved(null);
      setTyped(null);
    };
    window.addEventListener('keydown', closeSuggestions, true);
    return () => window.removeEventListener('keydown', closeSuggestions, true);
  }, [popupOpen]);

  const closeList = () => {
    setOpen(false);
    setMoved(null);
  };

  const browse = () => {
    setOpen(true);
    setMoved(null);
  };

  const selectSuggestion = (item: Suggestion) => {
    onChange(item.value);
    setTyped(null);
    setOpen(false);
    setMoved(null);
    inputRef.current?.focus();
  };

  const settleTypedText = (): boolean => {
    if (typed === null) return true;
    setTyped(null);
    if (typed === value) return true;
    const accepted = acceptsText?.(typed) !== false;
    if (accepted) onChange(typed);
    return accepted;
  };

  const moveHighlight = (step: 1 | -1) => {
    const items = open ? suggestions : suggestionsFor(query).slice(0, MAX_SUGGESTIONS);
    const from = open ? highlight : firstHighlight(items);
    const next = items[steppedHighlight(from, step, items.length)];
    setOpen(true);
    if (next === undefined) return false;
    setMoved(next.value);
    return true;
  };

  return (
    <div className="relative">
      <Popover
        open={popupOpen}
        onOpenChange={(next, details) => {
          const target = details.event.target;
          if (
            (details.reason === 'outside-press' || details.reason === 'focus-out') &&
            target instanceof Node &&
            (inputRef.current?.contains(target) || toggleRef.current?.contains(target))
          ) {
            details.cancel();
            return;
          }
          if (next) setOpen(true);
          else closeList();
        }}
      >
        <Input
          ref={(input) => {
            inputRef.current = input;
          }}
          id={id}
          type="text"
          value={typed ?? value}
          placeholder={placeholder}
          autoFocus={autoFocus}
          data-prop-autofocus={dataPropAutofocus}
          aria-invalid={ariaInvalid}
          aria-describedby={ariaDescribedBy}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={listOpen}
          aria-controls={listOpen ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          className={cn('pe-7', className)}
          onChange={(e) => {
            setTyped(e.target.value);
            browse();
          }}
          onFocus={(e) => {
            if (typed === null) e.currentTarget.select();
          }}
          onClick={(e) => {
            if (open) return;
            if (typed === null) e.currentTarget.select();
            browse();
          }}
          onBlur={() => {
            closeList();
            settleTypedText();
          }}
          onKeyDown={(e) => {
            if (isImeCompositionKey(e)) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if (moveHighlight(e.key === 'ArrowDown' ? 1 : -1)) e.preventDefault();
              return;
            }
            if (e.key === 'Enter') {
              const item = suggestions[highlight];
              if (item !== undefined) {
                e.preventDefault();
                selectSuggestion(item);
                return;
              }
              if (choiceGone) {
                e.preventDefault();
                return;
              }
              closeList();
              const settled = settleTypedText();
              if (onSubmit) {
                e.preventDefault();
                if (settled) onSubmit();
              }
              return;
            }
            if (e.key === 'Tab') {
              closeList();
            }
          }}
        />
        <button
          ref={toggleRef}
          type="button"
          tabIndex={-1}
          hidden={!hasChoices}
          aria-label={listLabel}
          aria-expanded={popupOpen}
          aria-controls={listOpen ? listboxId : undefined}
          data-suggestion-toggle=""
          className="absolute inset-y-0 end-0 flex w-7 cursor-pointer items-center justify-center text-muted-foreground [&[hidden]]:hidden"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            inputRef.current?.focus();
            if (open) closeList();
            else browse();
          }}
        >
          <ChevronDown className="size-3.5" aria-hidden="true" />
        </button>
        <PopoverContent
          anchor={inputRef}
          align="start"
          sideOffset={4}
          positionerClassName="z-70"
          className="w-(--anchor-width) p-1"
          aria-label={listLabel}
          initialFocus={false}
          finalFocus={false}
          data-ok-declines-keyboard=""
          onMouseDown={(e) => {
            e.preventDefault();
          }}
        >
          {listOpen && (
            <SuggestionList
              id={listboxId}
              label={listLabel}
              suggestions={suggestions}
              highlight={highlight}
              hasMore={found.length > suggestions.length}
              onHighlight={(item) => setMoved(item.value)}
              onSelect={selectSuggestion}
            />
          )}
          {messages.map((message) => (
            <p key={message} className="px-2 py-1 text-xs text-muted-foreground wrap-break-word">
              {message}
            </p>
          ))}
        </PopoverContent>
      </Popover>
      <span role="status" aria-live="polite" className="sr-only">
        {messages.join(' ')}
      </span>
    </div>
  );
}

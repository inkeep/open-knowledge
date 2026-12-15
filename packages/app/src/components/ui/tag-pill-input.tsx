'use client';

import {
  FRONTMATTER_TAG_GRAMMAR_HINT,
  isValidFrontmatterTagValue,
} from '@inkeep/openknowledge-core/frontmatter/tags';
import { useLingui } from '@lingui/react/macro';
import { AlertCircle, XIcon } from 'lucide-react';
import { type Ref, useEffect, useId, useRef, useState } from 'react';
import { Badge } from '@/components/ui/base-badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { insertAtSelection } from '@/lib/insert-at-selection';
import { cn } from '@/lib/utils';

interface TagPillListParsing {
  readonly split: (text: string) => readonly string[];
  readonly separate: (text: string) => {
    readonly complete: readonly string[];
    readonly draft: string;
  };
  readonly key: (entry: string) => string;
  readonly isList: (pasted: string) => boolean;
}

type TagPillInputProps = {
  value: string[];
  onChange: (next: string[]) => void;
  onBlur?: () => void;
  placeholder?: string;
  id?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
  disabled?: boolean;
  entryProblems?: ReadonlyMap<string, string>;
  spellCheck?: boolean;
  autoCapitalize?: string;
  autoComplete?: string;
  ref?: Ref<HTMLInputElement>;
} & (
  | { grammar?: 'frontmatter-tag'; listParsing?: never }
  | { grammar: 'free-text'; listParsing?: TagPillListParsing }
);

function TagPillInput({
  value,
  onChange,
  onBlur,
  placeholder,
  id,
  disabled,
  grammar = 'frontmatter-tag',
  entryProblems,
  listParsing,
  spellCheck,
  autoCapitalize,
  autoComplete,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  ref,
}: TagPillInputProps) {
  const { t } = useLingui();
  const [draft, setDraft] = useState('');
  const [editingEntry, setEditingEntry] = useState<string | null>(null);
  const [highlightedEntry, setHighlightedEntry] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const attachInput = (node: HTMLInputElement | null) => {
    inputRef.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };
  const [draftRejected, setDraftRejected] = useState(false);
  const fallbackId = useId();
  const grammarHintId = `${id ?? fallbackId}-grammar-hint`;
  const pillIdBase = `${id ?? fallbackId}-pill`;
  const resolvedPlaceholder = placeholder ?? t`Add tag`;

  const tagGrammar = grammar === 'frontmatter-tag';

  const clearDraft = () => {
    setDraft('');
    setDraftRejected(false);
    setEditingEntry(null);
  };

  const placeEntries = (
    parsing: TagPillListParsing,
    entries: readonly string[],
    replacing: string | null,
  ) => {
    const at = replacing === null ? -1 : value.indexOf(replacing);
    const kept = at === -1 ? value : value.filter((_, i) => i !== at);
    const listed = new Set(kept.map(parsing.key));
    const fresh = entries.filter((entry) => {
      const key = parsing.key(entry);
      if (listed.has(key)) return false;
      listed.add(key);
      return true;
    });
    if (at !== -1) onChange([...value.slice(0, at), ...fresh, ...value.slice(at + 1)]);
    else if (fresh.length > 0) onChange([...value, ...fresh]);
  };

  const addTag = (raw: string): boolean => {
    if (listParsing !== undefined) {
      placeEntries(listParsing, listParsing.split(raw), editingEntry);
      clearDraft();
      return true;
    }
    const tag = raw.trim();
    const editIndex = editingEntry === null ? -1 : value.indexOf(editingEntry);
    if (!tag) {
      if (editIndex !== -1) onChange(value.filter((_, i) => i !== editIndex));
      if (editingEntry !== null) clearDraft();
      return true;
    }
    if (tagGrammar && !isValidFrontmatterTagValue(tag)) {
      setDraftRejected(true);
      return false;
    }
    const normalized = tagGrammar && tag.startsWith('#') ? tag.slice(1) : tag;
    const duplicateAt = value.indexOf(normalized);
    if (editIndex === -1) {
      if (duplicateAt === -1) onChange([...value, normalized]);
      clearDraft();
      return true;
    }
    const next = value.map((entry, i) => (i === editIndex ? normalized : entry));
    onChange(
      duplicateAt === -1 || duplicateAt === editIndex
        ? next
        : next.filter((_, i) => i !== editIndex),
    );
    clearDraft();
    return true;
  };

  const removeAt = (i: number) => {
    onChange(value.filter((_, idx) => idx !== i));
  };

  const beginEdit = (entry: string) => {
    if (disabled) return;
    if (draft.trim() !== '') addTag(draft);
    setDraft(entry);
    setDraftRejected(false);
    setHighlightedEntry(null);
    setEditingEntry(entry);
  };

  const highlightedIndex = highlightedEntry === null ? -1 : value.indexOf(highlightedEntry);
  const highlightAt = (index: number | null) => {
    setHighlightedEntry(index === null ? null : (value[index] ?? null));
  };

  useEffect(() => {
    if (editingEntry === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editingEntry]);

  return (
    <div
      data-slot="tag-pill-input"
      aria-invalid={draftRejected ? 'true' : ariaInvalid}
      className={cn(
        'flex min-h-8 w-full flex-wrap items-center gap-1.5 rounded-lg border border-input bg-transparent px-2 py-1 text-sm transition-colors',
        'focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50',
        'aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20',
        'dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40',
        disabled && 'pointer-events-none opacity-60',
      )}
    >
      {value.map((tag, i) => {
        if (tag === editingEntry) return null;
        const invalid = tagGrammar && !isValidFrontmatterTagValue(tag);
        const problem = entryProblems?.get(tag);
        const flagged = invalid || problem !== undefined;
        const hint = problem ?? (invalid ? FRONTMATTER_TAG_GRAMMAR_HINT : undefined);
        const highlighted = tag === highlightedEntry;
        const hintId = hint === undefined ? undefined : `${pillIdBase}-${i}-hint`;
        const badge = (
          <Badge
            key={tag}
            id={`${pillIdBase}-${i}`}
            variant={flagged ? 'destructive' : 'secondary'}
            data-tag-invalid={invalid ? 'true' : undefined}
            data-tag-problem={problem !== undefined ? 'true' : undefined}
            data-highlighted={highlighted ? 'true' : undefined}
            className={cn(
              'max-w-full gap-1 pl-2 pr-1 normal-case',
              flagged && 'ring-1 ring-destructive/40',
              highlighted && 'ring-2 ring-ring/70',
            )}
          >
            {flagged ? <AlertCircle className="size-3 shrink-0" aria-hidden="true" /> : null}
            <button
              type="button"
              tabIndex={-1}
              className="min-w-0 cursor-pointer truncate rounded-sm font-mono"
              onDoubleClick={() => beginEdit(tag)}
              disabled={disabled}
              aria-label={t`Edit ${tag}`}
              aria-describedby={hintId}
              title={hint === undefined ? t`Double-click to edit` : undefined}
            >
              {tag}
            </button>
            <button
              type="button"
              onClick={() => {
                removeAt(i);
                inputRef.current?.focus();
              }}
              aria-label={t`Remove ${tag}`}
              aria-describedby={hintId}
              className="rounded-sm p-0.5 hover:bg-background/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
              disabled={disabled}
            >
              <XIcon className="size-3" aria-hidden="true" />
            </button>
            {hint === undefined ? null : (
              <span id={hintId} className="sr-only">
                {hint}
              </span>
            )}
          </Badge>
        );
        if (hint === undefined) return badge;
        return (
          <Tooltip key={tag}>
            <TooltipTrigger render={badge} />
            <TooltipContent>{hint}</TooltipContent>
          </Tooltip>
        );
      })}
      <input
        id={id}
        ref={attachInput}
        type="text"
        value={draft}
        onChange={(e) => {
          if (listParsing !== undefined && editingEntry === null) {
            const { complete, draft: rest } = listParsing.separate(e.target.value);
            if (complete.length > 0) placeEntries(listParsing, complete, null);
            setDraft(rest);
          } else {
            setDraft(e.target.value);
          }
          if (draftRejected) setDraftRejected(false);
          if (highlightedEntry !== null) setHighlightedEntry(null);
        }}
        onPaste={(e) => {
          if (listParsing === undefined || editingEntry !== null) return;
          const pasted = e.clipboardData.getData('text');
          if (!listParsing.isList(pasted)) return;
          e.preventDefault();
          placeEntries(
            listParsing,
            listParsing.split(insertAtSelection(e.currentTarget, draft, pasted)),
            null,
          );
          clearDraft();
          setHighlightedEntry(null);
        }}
        onKeyDown={(e) => {
          if (isImeCompositionKey(e)) return;
          const el = e.currentTarget;
          const caretAtStart = el.selectionStart === 0 && el.selectionEnd === 0;
          if (editingEntry === null && value.length > 0) {
            if (e.key === 'ArrowLeft' && (highlightedIndex !== -1 || caretAtStart)) {
              e.preventDefault();
              highlightAt(
                highlightedIndex === -1 ? value.length - 1 : Math.max(0, highlightedIndex - 1),
              );
              return;
            }
            if (e.key === 'ArrowRight' && highlightedIndex !== -1) {
              e.preventDefault();
              highlightAt(highlightedIndex === value.length - 1 ? null : highlightedIndex + 1);
              return;
            }
            if ((e.key === 'Home' || e.key === 'End') && highlightedIndex !== -1) {
              e.preventDefault();
              highlightAt(e.key === 'Home' ? 0 : value.length - 1);
              return;
            }
          }
          if (highlightedIndex !== -1 && editingEntry === null) {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              const entry = value[highlightedIndex];
              if (entry !== undefined) beginEdit(entry);
              return;
            }
            if (e.key === 'Backspace' || e.key === 'Delete') {
              e.preventDefault();
              const before = value[highlightedIndex - 1] ?? null;
              const after = value[highlightedIndex + 1] ?? null;
              removeAt(highlightedIndex);
              setHighlightedEntry(e.key === 'Backspace' ? (before ?? after) : (after ?? before));
              return;
            }
          }
          if (e.key === 'Enter') {
            if (draft.trim() || editingEntry !== null) {
              e.preventDefault();
              addTag(draft);
            }
          } else if (e.key === ',' && (listParsing === undefined || editingEntry !== null)) {
            e.preventDefault();
            if (draft.trim()) {
              addTag(draft);
            }
          } else if (e.key === 'Tab') {
            if (draft.trim()) {
              e.preventDefault();
              addTag(draft);
            }
          } else if (
            e.key === 'Backspace' &&
            draft === '' &&
            value.length > 0 &&
            editingEntry === null
          ) {
            e.preventDefault();
            removeAt(value.length - 1);
          } else if (e.key === 'Escape') {
            if (editingEntry !== null || draftRejected) {
              e.preventDefault();
              e.stopPropagation();
              clearDraft();
              setHighlightedEntry(null);
            } else if (highlightedIndex !== -1) {
              e.preventDefault();
              e.stopPropagation();
              setHighlightedEntry(null);
            }
          }
        }}
        onBlur={() => {
          if (draft.trim() || editingEntry !== null) {
            if (!addTag(draft) && editingEntry !== null) clearDraft();
          }
          setHighlightedEntry(null);
          onBlur?.();
        }}
        placeholder={value.length === 0 ? resolvedPlaceholder : ''}
        data-tag-invalid={draftRejected ? 'true' : undefined}
        aria-describedby={
          [draftRejected ? grammarHintId : undefined, ariaDescribedBy].filter(Boolean).join(' ') ||
          undefined
        }
        aria-invalid={draftRejected ? 'true' : ariaInvalid}
        aria-activedescendant={
          highlightedIndex === -1 ? undefined : `${pillIdBase}-${highlightedIndex}`
        }
        disabled={disabled}
        spellCheck={spellCheck}
        autoCapitalize={autoCapitalize}
        autoComplete={autoComplete}
        className={cn(
          'min-w-[8ch] flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed',
          draftRejected && 'text-destructive placeholder:text-destructive/60',
        )}
      />
      {draftRejected && (
        <span
          id={grammarHintId}
          role="alert"
          data-testid="tag-pill-input-error"
          className="w-full px-1 pt-0.5 text-xs text-destructive"
        >
          {FRONTMATTER_TAG_GRAMMAR_HINT}
        </span>
      )}
    </div>
  );
}

export { TagPillInput };

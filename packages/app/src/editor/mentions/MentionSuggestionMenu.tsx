import { useLingui } from '@lingui/react/macro';
import { Calendar, FileText, UserRound } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/base-button';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { hasDistinctPersonDetail } from '@/lib/person-detail';
import { cn } from '@/lib/utils';
import type { EditorMentionSuggestion } from './today-mention';

function suggestionText(item: EditorMentionSuggestion) {
  switch (item.kind) {
    case 'person':
      return {
        key: item.candidate.userId,
        title: item.candidate.displayName,
        detail: item.candidate.email,
      };
    case 'file':
      return {
        key: item.page.documentPath,
        title: item.page.title,
        detail: item.page.documentPath,
      };
    case 'date':
      return { key: `date:${item.text}`, title: item.label, detail: item.text };
  }
}

export function MentionSuggestionMenu({
  items,
  selectedIndex,
  onSelect,
  loading,
  error,
}: {
  items: EditorMentionSuggestion[];
  selectedIndex: number;
  onSelect: (item: EditorMentionSuggestion) => void;
  loading: boolean;
  error: boolean;
}) {
  const { t } = useLingui();
  const container = useRef<HTMLDivElement>(null);
  const selected = items[selectedIndex];
  useEffect(() => {
    container.current
      ?.querySelectorAll('[role="option"]')
      .item(selectedIndex)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);
  return (
    <div
      ref={container}
      className="w-80 max-w-[90vw] rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
    >
      {loading ? (
        <p role="status" className="px-2 py-1.5 text-sm">{t`Loading...`}</p>
      ) : error ? (
        <p role="status" className="px-2 py-1.5 text-sm">{t`Unable to load mentions`}</p>
      ) : null}
      <div
        role="listbox"
        aria-label={t`Mention suggestions`}
        className="subtle-scrollbar max-h-64 overflow-y-auto"
      >
        {items.map((item, index) => {
          const { key, title, detail } = suggestionText(item);
          return (
            <Button
              key={key}
              variant="ghost"
              role="option"
              aria-selected={index === selectedIndex}
              data-selected={index === selectedIndex}
              data-mention-kind={item.kind}
              className={cn(
                'h-auto w-full justify-start gap-2 px-2 py-1.5 text-left',
                index === selectedIndex && 'bg-accent',
                LIST_ITEM_HIGHLIGHT_CLASSES,
              )}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item)}
            >
              {item.kind === 'person' ? (
                <UserRound data-icon="inline-start" />
              ) : item.kind === 'file' ? (
                <FileText data-icon="inline-start" />
              ) : (
                <Calendar data-icon="inline-start" />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{title}</span>
                {item.kind !== 'person' || hasDistinctPersonDetail(title, detail) ? (
                  <span className="truncate text-xs text-muted-foreground">{detail}</span>
                ) : null}
              </span>
              <span className="text-xs text-muted-foreground">
                {item.kind === 'person' ? t`People` : item.kind === 'file' ? t`Files` : t`Date`}
              </span>
            </Button>
          );
        })}
      </div>
      {!loading && !error && items.length === 0 ? (
        <p role="status" className="px-2 py-1.5 text-sm">{t`No matches`}</p>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {selected === undefined ? null : suggestionText(selected).title}
      </span>
    </div>
  );
}

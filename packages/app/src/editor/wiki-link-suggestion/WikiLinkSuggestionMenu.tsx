import { t } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { FilePlus2, Link } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from '@/components/ui/list-item-states';
import { viewerExtensionOfPath } from '@/lib/asset-view';
import { pageLabelOf } from '@/lib/listed-entry';
import { cn } from '@/lib/utils';
import type { WikiLinkSuggestionItem } from '../extensions/wiki-link-suggestion';
import { getFileIcon } from '../registry/file-icons';

function itemIcon(item: WikiLinkSuggestionItem) {
  if (item.kind === 'create') {
    return <FilePlus2 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  if (item.kind === 'link') {
    return <Link className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
  }
  const assetExt = item.kind === 'asset' ? viewerExtensionOfPath(item.path) : undefined;
  const Icon = getFileIcon({ kind: item.kind, assetExt });
  return <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

interface WikiLinkSuggestionMenuProps {
  items: WikiLinkSuggestionItem[];
  query: string;
  selectedIndex: number;
  onSelect: (item: WikiLinkSuggestionItem) => void;
  loading?: boolean;
  error?: string | null;
  mode?: 'page' | 'anchor';
  pageTarget?: string;
  anchorQuery?: string;
  hasMore?: boolean;
}

function itemKey(item: WikiLinkSuggestionItem): string {
  if (item.kind === 'asset') return item.target;
  return item.kind === 'anchor' ? `${item.documentPath}#${item.slug}` : item.documentPath;
}

type PageSuggestion = Extract<WikiLinkSuggestionItem, { kind: 'page' }>;

function sharedPageTitles(items: readonly WikiLinkSuggestionItem[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'page') continue;
    if (seen.has(item.title)) shared.add(item.title);
    seen.add(item.title);
  }
  return shared;
}

function pageSecondaryLabel(item: PageSuggestion, sharedTitles: ReadonlySet<string>) {
  if (sharedTitles.has(item.title)) return item.documentPath;
  const label = pageLabelOf(item.documentPath);
  return item.title === label ? null : label;
}

function announcementText(item: WikiLinkSuggestionItem, sharedTitles: ReadonlySet<string>): string {
  if (item.kind === 'anchor') {
    const { level, text } = item;
    return t`Heading H${level}: ${text}`;
  }
  if (item.kind === 'asset') {
    const { title } = item;
    return t`Asset: ${title}`;
  }
  if (item.kind === 'create' || item.kind === 'link') return item.actionLabel;
  return sharedTitles.has(item.title) ? item.documentPath : item.title;
}

export function WikiLinkSuggestionMenu({
  items,
  query,
  selectedIndex,
  onSelect,
  loading = false,
  error = null,
  mode = 'page',
  pageTarget = '',
  anchorQuery = '',
  hasMore = false,
}: WikiLinkSuggestionMenuProps) {
  const { t } = useLingui();
  const containerRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();
  const activeDescendant =
    selectedIndex >= 0 && selectedIndex < items.length
      ? `${listboxId}-option-${selectedIndex}`
      : undefined;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const options = container.querySelectorAll('[role="option"]');
    const selected = options.item(selectedIndex);
    if (selected) selected.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex]);

  const preventFocusSteal = (e: React.MouseEvent) => e.preventDefault();

  if (loading) {
    return (
      <div
        ref={containerRef}
        role="status"
        aria-live="polite"
        className="w-80 rounded-lg border bg-popover p-2 shadow-md text-sm text-muted-foreground"
        style={{ maxHeight: 'var(--suggestion-menu-max-height, 40vh)' }}
        onMouseDown={preventFocusSteal}
      >
        {mode === 'anchor' ? t`Loading headings for ${pageTarget}` : t`Loading pages`}
      </div>
    );
  }

  if (items.length === 0) {
    const trimmedAnchorQuery = anchorQuery.trim();
    const trimmedQuery = query.trim();
    const emptyMsg =
      error ??
      (mode === 'anchor'
        ? trimmedAnchorQuery
          ? t`No headings match "${trimmedAnchorQuery}"`
          : t`No headings in ${pageTarget}`
        : trimmedQuery
          ? t`No pages found for "${trimmedQuery}"`
          : t`No pages found`);

    return (
      <div
        ref={containerRef}
        role="status"
        aria-live="polite"
        className="w-80 rounded-lg border bg-popover p-2 shadow-md text-sm text-muted-foreground"
        style={{ maxHeight: 'var(--suggestion-menu-max-height, 40vh)' }}
        onMouseDown={preventFocusSteal}
      >
        {emptyMsg}
      </div>
    );
  }

  const sharedTitles = sharedPageTitles(items);
  const selectedItem =
    selectedIndex >= 0 && selectedIndex < items.length ? items[selectedIndex] : null;

  return (
    <div
      ref={containerRef}
      role="listbox"
      aria-label={mode === 'anchor' ? t`Heading suggestions` : t`Wiki link suggestions`}
      aria-activedescendant={activeDescendant}
      tabIndex={-1}
      onMouseDown={preventFocusSteal}
      className="w-80 overflow-y-auto subtle-scrollbar rounded-lg border bg-popover p-1 shadow-md"
      style={{ maxHeight: 'var(--suggestion-menu-max-height, 40vh)' }}
    >
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {selectedItem ? announcementText(selectedItem, sharedTitles) : ''}
      </span>
      {error && <div className="rounded-md px-2 py-1.5 text-xs text-warning">{error}</div>}
      {mode === 'anchor' && (
        <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
          {pageTarget}
        </div>
      )}
      {items.map((item, idx) => {
        const isSelected = idx === selectedIndex;
        const key = itemKey(item);
        const pageLabel = item.kind === 'page' ? pageSecondaryLabel(item, sharedTitles) : null;

        if (item.kind === 'anchor') {
          return (
            <button
              key={key}
              id={`${listboxId}-option-${idx}`}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-selected={isSelected}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-left',
                isSelected && 'bg-accent text-accent-foreground',
                LIST_ITEM_HIGHLIGHT_CLASSES,
              )}
              style={{ paddingLeft: `${(item.level - 1) * 10 + 8}px` }}
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
            >
              <span className="w-6 shrink-0 font-mono text-[10px] text-muted-foreground">
                H{item.level}
              </span>
              <span className="truncate font-medium">{item.text}</span>
            </button>
          );
        }

        return (
          <button
            key={key}
            id={`${listboxId}-option-${idx}`}
            type="button"
            role="option"
            aria-selected={isSelected}
            data-selected={isSelected}
            className={cn(
              'flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-sm text-left',
              isSelected && 'bg-accent text-accent-foreground',
              LIST_ITEM_HIGHLIGHT_CLASSES,
            )}
            onMouseDown={(e) => {
              e.preventDefault();
              onSelect(item);
            }}
          >
            <span className="mt-0.5">{itemIcon(item)}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium">
                {item.kind === 'create' || item.kind === 'link' ? item.actionLabel : item.title}
              </span>
              {pageLabel !== null && (
                <span className="line-clamp-2 break-all text-xs text-muted-foreground">
                  {pageLabel}
                </span>
              )}
              {item.kind === 'asset' && (
                <span className="line-clamp-2 break-all text-xs text-muted-foreground">
                  {item.path}
                </span>
              )}
              {item.kind === 'create' && (
                <span className="line-clamp-2 break-all text-xs text-muted-foreground">
                  {item.documentPath}.md
                </span>
              )}
            </span>
          </button>
        );
      })}
      {hasMore && (
        <div
          data-prop-suggestion-more-hint=""
          className="border-t border-border mt-1 px-2 py-1.5 text-xs text-muted-foreground"
        >
          {mode === 'anchor'
            ? t`Showing top ${items.length} headings — keep typing to narrow`
            : t`Showing top ${items.length} matches — keep typing to narrow`}
        </div>
      )}
    </div>
  );
}

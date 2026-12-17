import { i18n } from '@lingui/core';
import { Plural, Trans } from '@lingui/react/macro';
import { Clock3, FolderOpen, Link2 } from 'lucide-react';
import { useState } from 'react';
import { TooltipContent } from '@/components/ui/base-tooltip';
import { timeAgo } from '@/lib/time-display';
import type { InternalDocPreview } from './internal-doc-preview.ts';

function formatEditedAgo(iso: string, now: number): string | null {
  return timeAgo(iso, i18n.locale, now);
}

export function InternalDocPreviewCard({
  preview,
  standalone = false,
}: {
  preview: Omit<InternalDocPreview, 'documentPath'>;
  standalone?: boolean;
}) {
  const [now] = useState(() => Date.now());
  const editedAgo = preview.lastEditedAt ? formatEditedAgo(preview.lastEditedAt, now) : null;
  const hasTags = preview.tags !== undefined && preview.tags.length > 0;
  const hasMeta = editedAgo !== null || preview.backlinkCount !== undefined;

  return (
    <div
      data-slot="internal-doc-preview-card"
      className={standalone ? '' : 'mt-2.5 border-t border-border/70 pt-2.5'}
    >
      <div
        data-slot="internal-doc-preview-title"
        className="truncate text-sm font-medium text-foreground"
      >
        {preview.title}
      </div>

      {preview.folderPath ? (
        <div
          data-slot="internal-doc-preview-folder"
          className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground"
        >
          <FolderOpen className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{preview.folderPath}</span>
        </div>
      ) : null}

      {hasTags ? (
        <div data-slot="internal-doc-preview-tags" className="mt-1.5 flex flex-wrap gap-1">
          {preview.tags?.map((tag) => (
            <span
              key={tag}
              className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
            >
              {tag}
            </span>
          ))}
        </div>
      ) : null}

      {preview.excerpt !== undefined ? (
        preview.excerpt ? (
          <p
            data-slot="internal-doc-preview-excerpt"
            className="mt-1.5 line-clamp-3 text-xs text-muted-foreground"
          >
            {preview.excerpt}
          </p>
        ) : (
          <p
            data-slot="internal-doc-preview-empty"
            className="mt-1.5 text-xs italic text-muted-foreground/70"
          >
            <Trans>No excerpt</Trans>
          </p>
        )
      ) : null}

      {hasMeta ? (
        <div
          data-slot="internal-doc-preview-meta"
          className="mt-1.5 flex items-center gap-2.5 text-[11px] text-muted-foreground/80"
        >
          {editedAgo ? (
            <span className="flex items-center gap-1">
              <Clock3 className="size-3 shrink-0" aria-hidden="true" />
              <Trans>Edited {editedAgo}</Trans>
            </span>
          ) : null}
          {preview.backlinkCount !== undefined ? (
            <span className="flex items-center gap-1">
              <Link2 className="size-3 shrink-0" aria-hidden="true" />
              <Plural value={preview.backlinkCount} one="# backlink" other="# backlinks" />
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function InternalDocPreviewTooltipContent({
  preview,
}: {
  preview: Omit<InternalDocPreview, 'documentPath'>;
}) {
  return (
    <TooltipContent
      sideOffset={6}
      arrow={false}
      className="w-80 max-w-[90vw] border bg-popover p-3 text-popover-foreground shadow-md"
    >
      <InternalDocPreviewCard preview={preview} standalone />
    </TooltipContent>
  );
}

import { isDocExtension } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { filterVisibleEntries } from '@/components/file-tree-utils';
import { JumpBackIn } from '@/components/home/JumpBackIn';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { routeHref } from '@/lib/app-route';
import { hashFromDocPath } from '@/lib/doc-hash';
import { pageTitleOf } from '@/lib/listed-entry';
import { instantOf } from '@/lib/time';
import { timeBefore } from '@/lib/time-display';

const RECENT_FILES = 5;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function recentFiles(entries: readonly DocumentListEntry[]) {
  return filterVisibleEntries(entries)
    .flatMap(({ kind, docExt, path, isSymlink, modified }) => {
      const edited = instantOf(modified)?.getTime();
      if (
        kind !== 'document' ||
        path === undefined ||
        !isDocExtension(docExt) ||
        isSymlink ||
        edited === undefined
      )
        return [];
      return [
        {
          path: storedDocumentPath(path),
          name: pageTitleOf(path),
          edited,
        },
      ];
    })
    .sort((a, b) => b.edited - a.edited)
    .slice(0, RECENT_FILES);
}

export function RecentFiles({ entries }: { readonly entries: readonly DocumentListEntry[] }) {
  const { i18n } = useLingui();
  const now = useActivityClock();
  const files = recentFiles(entries);
  if (files.length === 0) return null;
  return (
    <JumpBackIn>
      <ul className="-mx-2 flex flex-col">
        {files.map(({ path, name, edited }) => {
          const displayName = escapeNameForDisplay(name);
          const editedAgo = timeBefore(edited, i18n.locale, now, { within: WEEK_MS });
          return (
            <li key={path} data-blob-perch={displayName}>
              <a
                href={routeHref(hashFromDocPath(path))}
                className="flex items-baseline justify-between gap-4 rounded-md px-2 py-1.5 outline-hidden hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring"
              >
                <bdi className="min-w-0 truncate text-sm" translate="no">
                  {displayName}
                </bdi>
                <span className="shrink-0 text-1sm text-muted-foreground">
                  <Trans>Edited {editedAgo}</Trans>
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </JumpBackIn>
  );
}

import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import { useId } from 'react';
import { Button } from '@/components/ui/base-button';
import { dismissRenameLinkRepair, useRenameLinkReports } from '@/lib/rename-link-repair';

export function RenameLinkWarning({ onDismiss }: { onDismiss: () => void }) {
  const reports = useRenameLinkReports();
  const headingId = useId();
  return (
    <div>
      <div
        aria-live="polite"
        aria-atomic="true"
        role={reports.length > 0 ? 'status' : undefined}
        className="sr-only"
      >
        {reports.length > 0 && (
          <span key={reports.length}>
            <Trans>Move completed. Some links need repair.</Trans>
          </span>
        )}
      </div>
      {reports.length > 0 && (
        <section
          aria-labelledby={headingId}
          className="mx-2 mb-2 rounded-md border border-warning/30 bg-warning/5 p-2 text-xs text-warning"
        >
          <p id={headingId} className="flex items-start gap-1.5 font-medium">
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
            <Trans>Move completed. Some links need repair.</Trans>
          </p>
          <p className="mt-1">
            <Trans>Fix the remaining links by hand.</Trans>
          </p>
          <ul
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users need a focusable repair list to scroll long reports.
            tabIndex={0}
            aria-labelledby={headingId}
            className="subtle-scrollbar mt-2 max-h-40 space-y-2 overflow-y-auto break-words"
          >
            {reports.map(({ id, fromPath, toPath, pages, unlisted }) => (
              <li key={id}>
                <p className="font-medium" dir="ltr">
                  <bdi>{escapeNameForDisplay(fromPath)}</bdi> →{' '}
                  <bdi>{escapeNameForDisplay(toPath)}</bdi>
                </p>
                {pages.length > 0 && (
                  <ul className="ms-3 list-disc">
                    {pages.map((documentPath) => (
                      <li key={documentPath} className="font-medium" dir="auto">
                        {escapeNameForDisplay(documentPath)}
                      </li>
                    ))}
                  </ul>
                )}
                {unlisted && (
                  <p className="mt-1">
                    <Trans>
                      Some affected pages could not be listed. Search for links to the old path
                      shown above and fix them by hand.
                    </Trans>
                  </p>
                )}
              </li>
            ))}
          </ul>
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 h-7 text-xs"
            onClick={() => {
              onDismiss();
              dismissRenameLinkRepair();
            }}
          >
            <Trans>Dismiss</Trans>
          </Button>
        </section>
      )}
    </div>
  );
}

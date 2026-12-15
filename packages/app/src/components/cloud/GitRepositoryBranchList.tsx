import { Trans } from '@lingui/react/macro';
import { GitBranch } from 'lucide-react';
import { GitName } from '@/components/folder-sync/folder-sync-copy';
import { repositoryLabel } from '@/lib/cloud-folder-safety';

export interface GitRepositoryBranchEntry {
  readonly coverageRoot: string;
  readonly worktreeRoot: string;
  readonly branch: string | null;
}

export function GitRepositoryBranchList({
  entries,
  label,
  testIdPrefix,
  listTestId,
  framed = true,
}: {
  readonly entries: readonly GitRepositoryBranchEntry[];
  readonly label: string;
  readonly testIdPrefix: string;
  readonly listTestId?: string;
  readonly framed?: boolean;
}) {
  return (
    <ul
      className={
        framed
          ? 'flex flex-col divide-y divide-border rounded-md border border-border'
          : 'flex flex-col divide-y divide-border'
      }
      aria-label={label}
      data-testid={listTestId}
    >
      {entries.map((entry) => (
        <li
          key={entry.coverageRoot}
          className={
            framed
              ? 'flex items-center gap-2.5 px-3 py-2'
              : 'flex items-center gap-2.5 py-2 first:pt-0 last:pb-0'
          }
          data-testid={`${testIdPrefix}-repository`}
          data-coverage-root={entry.coverageRoot}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm wrap-anywhere">
              {entry.coverageRoot === '' ? (
                <span>{repositoryLabel(entry.coverageRoot)}</span>
              ) : (
                <bdi dir="ltr" translate="no">
                  {entry.coverageRoot}
                </bdi>
              )}
            </span>
            <bdi
              className="text-1sm wrap-anywhere text-muted-foreground"
              dir="ltr"
              translate="no"
              data-testid={`${testIdPrefix}-path`}
            >
              {entry.worktreeRoot}
            </bdi>
          </div>
          <span
            className="flex max-w-1/2 shrink-0 items-center gap-1.5 text-sm text-muted-foreground"
            data-testid={`${testIdPrefix}-name`}
          >
            {entry.branch === null ? (
              <span>
                <Trans>No branch checked out</Trans>
              </span>
            ) : (
              <>
                <GitBranch aria-hidden="true" className="size-3.5 shrink-0" />
                <GitName name={entry.branch} />
              </>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

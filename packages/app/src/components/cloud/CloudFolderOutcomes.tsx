import type { CloudFolderSafety } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { checkingOutcomeCopy } from '@/lib/cloud-folder-review';
import { cn } from '@/lib/utils';

export function outcomesWorthShowing(safety: CloudFolderSafety | null | undefined): boolean {
  if (safety === null || safety === undefined) return false;
  return (safety.outcomes ?? null) !== null || (safety.pendingOutcomeCount ?? 0) > 0;
}

export function CloudFolderOutcomes({
  safety,
  stopReason,
  className,
}: {
  safety: CloudFolderSafety;
  stopReason?: string | null;
  className?: string;
}) {
  const { t } = useLingui();
  const outcomes = safety.outcomes ?? null;
  const checking = Math.max(outcomes?.checking ?? 0, safety.pendingOutcomeCount ?? 0);
  const rows: { readonly key: string; readonly label: string; readonly count: number }[] =
    outcomes === null
      ? []
      : [
          { key: 'applied', label: t`Applied`, count: outcomes.applied },
          { key: 'refused', label: t`Not applied`, count: outcomes.refused },
          { key: 'checking', label: t`Checking outcome`, count: outcomes.checking },
          { key: 'not-attempted', label: t`Not attempted`, count: outcomes.notAttempted },
        ];
  return (
    <div
      className={cn('flex flex-col gap-1.5', className)}
      data-testid="cloud-folder-outcomes"
      role="status"
    >
      {checking > 0 ? (
        <p className="text-sm font-medium" data-testid="cloud-folder-outcomes-checking">
          {checkingOutcomeCopy(checking)}
        </p>
      ) : null}
      {rows.length === 0 ? null : (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-xs">
          {rows.map((row) => (
            <div key={row.key} className="contents" data-testid={`cloud-folder-outcome-${row.key}`}>
              <dt className="text-muted-foreground">{row.label}</dt>
              <dd className="tabular-nums">{row.count}</dd>
            </div>
          ))}
        </dl>
      )}
      {outcomes !== null && outcomes.refused > 0 && stopReason ? (
        <p className="text-xs" data-testid="cloud-folder-outcome-reason">
          <Trans>Not applied because: {stopReason}</Trans>
        </p>
      ) : null}
      {outcomes?.interrupted === true ? (
        <p
          className="text-muted-foreground text-xs"
          data-testid="cloud-folder-outcomes-interrupted"
        >
          <Trans>
            Changes already applied stay applied. The remaining changes need a fresh review.
          </Trans>
        </p>
      ) : null}
    </div>
  );
}

import {
  type MeasureRecord,
  PLAN_STORAGE_MEASURE_IDS,
  type PlanStorageMeasureId,
} from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Skeleton } from '@/components/ui/skeleton';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import { type StorageAmount, workspaceUsageAnswer } from '@/lib/workspace-storage-notice';
import { SettingsActionRow, SettingsRowLabel } from '@/settings/kit/settings-action-row';
import { SettingsNavButton } from '@/settings/kit/settings-nav-button';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';
import { ShellLoadError } from './ShellLoadError';
import { SETTINGS_STORAGE_SECTION } from './settings-sections';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';

export function BillingStorageUsage({
  accountId,
  workspace,
}: {
  readonly accountId: string;
  readonly workspace: ShellWorkspace;
}) {
  const { t } = useLingui();
  const usage = useQuery(shellQueries(accountId).workspaceUsage(workspace.workspaceId));
  const amount = (value: StorageAmount) => {
    const used = formatLocalizedDecimalByteSize(value.usedBytes);
    if (value.limitBytes === null) return t`${used} used`;
    const limit = formatLocalizedDecimalByteSize(value.limitBytes);
    return t`${used} of ${limit}`;
  };
  const labels = {
    documentStorage: t`Documents`,
    assetStorage: t`Assets`,
  } satisfies MeasureRecord<PlanStorageMeasureId, string>;
  const totals = usage.data === undefined ? undefined : workspaceUsageAnswer(usage.data);
  const lines =
    totals === undefined
      ? []
      : PLAN_STORAGE_MEASURE_IDS.flatMap((measure) => {
          const value = totals[measure];
          return value === undefined ? [] : [{ label: labels[measure], text: amount(value) }];
        });
  return (
    <SettingsActionRow
      entry="billing.storage"
      action={
        <SettingsNavButton
          className="text-foreground"
          render={
            <Link
              to="/$workspace/~/settings/$"
              params={{ workspace: workspace.alias, _splat: SETTINGS_STORAGE_SECTION }}
              aria-label={t`View storage`}
            />
          }
        >
          <Trans context="link to a page">View</Trans>
        </SettingsNavButton>
      }
    >
      <SettingsRowLabel />
      <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>
        {usage.isPending ? (
          <span aria-busy="true">
            <span className="sr-only">
              <Trans>Loading</Trans>
            </span>
            <Skeleton className="h-4 w-48" />
          </span>
        ) : usage.data === undefined ? (
          <ShellLoadError
            message={<Trans>Storage couldn't be loaded.</Trans>}
            onRetry={() => void usage.refetch()}
          />
        ) : (
          <span className="tabular-nums">
            {lines.map((line, index) => (
              <span key={line.label}>
                {index === 0 ? null : (
                  <>
                    {' '}
                    <span aria-hidden="true">·</span>{' '}
                  </>
                )}
                {line.label} {line.text}
              </span>
            ))}
          </span>
        )}
      </div>
    </SettingsActionRow>
  );
}

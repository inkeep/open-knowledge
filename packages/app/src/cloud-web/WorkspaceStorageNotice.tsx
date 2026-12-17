import type { MeasureRecord, PlanStorageMeasureId } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { CircleAlertIcon, TriangleAlertIcon, XIcon } from 'lucide-react';
import type { ReactElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { billingOffered } from '@/lib/cloud-brain-catalog';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import { cn } from '@/lib/utils';
import {
  dismissWorkspaceStorageNotice,
  type WorkspaceStorageNotice as StorageNotice,
  useUndismissedWorkspaceStorageNotice,
  workspaceStorageReading,
  workspaceUsageAnswer,
} from '@/lib/workspace-storage-notice';
import { isSubscribed } from '@/settings/sections/billing-view';
import { SETTINGS_STORAGE_SECTION, WORKSPACE_BILLING_SECTION } from './settings-sections';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';
import { storageRemedy } from './storage-remedy';

const NOTICE_LINK_CLASS = cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'shrink-0');

export function WorkspaceStorageNotice({
  accountId,
  workspace,
}: {
  readonly accountId: string;
  readonly workspace: ShellWorkspace;
}) {
  const { t } = useLingui();
  const queries = shellQueries(accountId);
  const usage = useQuery(queries.workspaceUsage(workspace.workspaceId));
  const plans = useQuery(queries.planOffers());
  const notice = useUndismissedWorkspaceStorageNotice(
    usage.data === undefined
      ? null
      : workspaceStorageReading(accountId, workspaceUsageAnswer(usage.data)),
  );
  if (notice === null) return null;
  const remedy = storageRemedy(
    workspace.kind === undefined || workspace.plan === undefined
      ? undefined
      : { kind: workspace.kind, plan: workspace.plan },
    plans.data,
  );
  const canManage = billingOffered(workspace);
  const canTalkToSales = canManage && remedy === 'talk-to-sales' && isSubscribed(workspace);
  const canUpgrade = canManage && remedy === 'upgrade';
  const near = notice.status === 'near';
  const Icon = near ? TriangleAlertIcon : CircleAlertIcon;
  return (
    <div
      role="status"
      className={cn(
        'flex items-center gap-3 rounded-lg border py-2 ps-3.5 pe-2 text-sm',
        near ? 'border-warning/30 bg-warning/5' : 'border-destructive/20 bg-destructive/5',
      )}
    >
      <Icon
        aria-hidden="true"
        className={cn('size-4 shrink-0', near ? 'text-warning' : 'text-destructive')}
      />
      <p className="min-w-0 flex-1 font-medium **:data-[slot=entity-name]:font-semibold">
        <StorageNoticeTitle name={workspace.name} notice={notice} />
      </p>
      {canTalkToSales || canUpgrade ? (
        canTalkToSales ? (
          <a href={CLOUD_LINKS.talkToSales} className={NOTICE_LINK_CLASS}>
            <Trans>Talk to sales</Trans>
          </a>
        ) : (
          <Link
            to="/$workspace/~/settings/$"
            params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
            className={NOTICE_LINK_CLASS}
          >
            <Trans>Upgrade</Trans>
          </Link>
        )
      ) : (
        <Link
          to="/$workspace/~/settings/$"
          params={{ workspace: workspace.alias, _splat: SETTINGS_STORAGE_SECTION }}
          className={NOTICE_LINK_CLASS}
        >
          <Trans>See storage</Trans>
        </Link>
      )}
      <Button
        variant="ghost"
        size="icon-sm"
        className="shrink-0"
        aria-label={t`Dismiss`}
        onClick={() => dismissWorkspaceStorageNotice(notice)}
      >
        <XIcon aria-hidden="true" />
      </Button>
    </div>
  );
}

function StorageNoticeTitle({
  name: workspaceName,
  notice,
}: {
  name: string;
  notice: StorageNotice;
}) {
  const name = renderEntityName(workspaceName);
  const named = notice.status === 'over' ? notice.over : notice.near;
  const limit = named.length > 1 ? 'several' : named[0].limit;
  if (notice.status === 'near') {
    if (limit === 'several') return <Trans>{name} is close to its storage limits.</Trans>;
    const closeTo = {
      documentStorage: <Trans>{name} is close to its document storage limit.</Trans>,
      assetStorage: <Trans>{name} is close to its asset storage limit.</Trans>,
    } satisfies MeasureRecord<PlanStorageMeasureId, ReactElement>;
    return closeTo[limit];
  }
  if (limit === 'several') return <Trans>{name} is over its storage limits.</Trans>;
  const overIts = {
    documentStorage: <Trans>{name} is over its document storage limit.</Trans>,
    assetStorage: <Trans>{name} is over its asset storage limit.</Trans>,
  } satisfies MeasureRecord<PlanStorageMeasureId, ReactElement>;
  return overIts[limit];
}

import type { MeasureRecord, PlanStorageMeasureId } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { shellQueries } from '@/cloud-web/shell-data';
import { HEADER_BANNER_LINK_PROPS, HeaderBanner } from '@/components/HeaderBanner';
import { TextLink } from '@/components/ui/text-link';
import { type AccountLinks, workspaceSettingsUrl } from '@/lib/account-links';
import { useControlPlane } from '@/lib/brain-capabilities';
import { useBrainCapacityFull } from '@/lib/brain-capacity-notice';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import { usePageAccountId } from '@/lib/page-account';
import {
  dismissWorkspaceStorageNotice,
  type StorageLimitUse,
  useUndismissedWorkspaceStorageNotice,
  type WorkspaceStorageNotice,
  workspaceStorageReading,
  workspaceUsageAnswer,
} from '@/lib/workspace-storage-notice';

export function WorkspaceStorageSentence({ reading }: { reading: WorkspaceStorageNotice }) {
  const { t, i18n } = useLingui();
  const amount = ({ limit, usedBytes, limitBytes }: StorageLimitUse) => {
    const used = formatLocalizedDecimalByteSize(usedBytes);
    const allowed = formatLocalizedDecimalByteSize(limitBytes);
    const amounts = {
      documentStorage: t`${used} of ${allowed} of documents`,
      assetStorage: t`${used} of ${allowed} of assets`,
    } satisfies MeasureRecord<PlanStorageMeasureId, string>;
    return amounts[limit];
  };
  const named = (reading.status === 'over' ? reading.over : reading.near).map(amount);
  const lastAmount = named.length > 1 ? named.at(-1) : undefined;
  const firstAmount = new Intl.ListFormat(i18n.locale, { type: 'unit' }).format(
    lastAmount === undefined ? named : named.slice(0, -1),
  );
  const secondAmount = lastAmount ?? null;
  if (reading.status === 'near')
    return (
      <>
        {secondAmount === null
          ? t`This workspace is close to its storage limit: ${firstAmount}.`
          : t`This workspace is close to its storage limits: ${firstAmount} and ${secondAmount}.`}
      </>
    );
  return (
    <>
      {secondAmount === null
        ? t`This workspace is over its storage plan: ${firstAmount}.`
        : t`This workspace is over its storage plan: ${firstAmount} and ${secondAmount}.`}
    </>
  );
}

export function WorkspaceStorageBanner() {
  const controlPlane = useControlPlane();
  const links = controlPlane.kind === 'cloud' ? controlPlane.links : null;
  const accountId = usePageAccountId();
  const brainFull = useBrainCapacityFull();
  if (links === null || accountId === null) return null;
  return <CloudWorkspaceStorageBanner accountId={accountId} links={links} brainFull={brainFull} />;
}

function CloudWorkspaceStorageBanner({
  accountId,
  links,
  brainFull,
}: {
  readonly accountId: string;
  readonly links: AccountLinks;
  readonly brainFull: boolean;
}) {
  const usage = useQuery(shellQueries(accountId).workspaceUsage(links.workspaceId));
  const reading = useUndismissedWorkspaceStorageNotice(
    usage.data === undefined
      ? null
      : workspaceStorageReading(accountId, workspaceUsageAnswer(usage.data)),
  );
  if (reading === null || brainFull) return null;
  const manageUrl = workspaceSettingsUrl(links, 'storage');

  return (
    <HeaderBanner
      severity="warning"
      testId="workspace-storage-banner"
      onDismiss={() => dismissWorkspaceStorageNotice(reading)}
      actions={
        <TextLink external href={manageUrl} {...HEADER_BANNER_LINK_PROPS}>
          <Trans>See storage</Trans>
        </TextLink>
      }
    >
      <WorkspaceStorageSentence reading={reading} />
    </HeaderBanner>
  );
}

import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import {
  HEADER_BANNER_CODE_CLASS,
  HEADER_BANNER_LINK_PROPS,
  HeaderBanner,
} from '@/components/HeaderBanner';
import { TextLink } from '@/components/ui/text-link';
import { i18n } from '@/lib/i18n';
import {
  dismissEarlierBrainsNotice,
  dismissRebuiltBrainNotice,
  dismissSetAsideBrainNotice,
  useEarlierBrainsNotice,
  useRebuiltBrainNotice,
  useSetAsideBrainNotice,
} from '@/lib/local-host-upgrade-notices';
import { V0_DOCS_URL } from '@/lib/social-links';

const LOCAL_HOST_UPGRADE_DOCS_URL = `${V0_DOCS_URL}/reference/local-host-upgrade`;
const RECOVER_PAGE_DOCS_URL = `${LOCAL_HOST_UPGRADE_DOCS_URL}#recover-a-page-after-a-local-database-rebuild`;

function UpgradeNotice({
  testId,
  onDismiss,
  children,
  detail,
  docsUrl = LOCAL_HOST_UPGRADE_DOCS_URL,
  docsLabel,
}: {
  readonly testId: string;
  readonly onDismiss: () => void;
  readonly children: ReactNode;
  readonly detail?: ReactNode;
  readonly docsUrl?: string;
  readonly docsLabel?: ReactNode;
}) {
  return (
    <HeaderBanner
      severity="info"
      detail={detail}
      testId={testId}
      onDismiss={onDismiss}
      actions={
        <TextLink external href={docsUrl} {...HEADER_BANNER_LINK_PROPS}>
          {docsLabel ?? <Trans>How OpenKnowledge upgrades local folders</Trans>}
        </TextLink>
      }
    >
      {children}
    </HeaderBanner>
  );
}

const PATH_CLASS = `${HEADER_BANNER_CODE_CLASS} wrap-anywhere`;

function PathList({ paths }: { readonly paths: readonly string[] }) {
  const parts = new Intl.ListFormat(i18n.locale, { style: 'long', type: 'conjunction' })
    .formatToParts(paths)
    .map((part, index) => ({ ...part, key: `${index}:${part.value}` }));
  return parts.map((part) =>
    part.type === 'element' ? (
      <code key={part.key} className={PATH_CLASS} dir="ltr" translate="no">
        {part.value}
      </code>
    ) : (
      part.value
    ),
  );
}

export function RebuiltBrainNotice() {
  const path = useRebuiltBrainNotice();
  if (path === undefined) return null;
  return (
    <UpgradeNotice
      testId="rebuilt-brain-notice"
      onDismiss={dismissRebuiltBrainNotice}
      docsUrl={RECOVER_PAGE_DOCS_URL}
      docsLabel={<Trans>How to recover a page</Trans>}
      detail={
        <Trans>
          Version history, comments, Trash and unsynced edits may be missing. Keep the backup at{' '}
          <code className={PATH_CLASS} dir="ltr" translate="no">
            {path}
          </code>
          .
        </Trans>
      }
    >
      <Trans>Rebuilt this brain from its folder</Trans>
    </UpgradeNotice>
  );
}

export function SetAsideBrainNotice() {
  const path = useSetAsideBrainNotice();
  if (path === undefined) return null;
  return (
    <UpgradeNotice testId="set-aside-project-notice" onDismiss={dismissSetAsideBrainNotice}>
      <Trans>
        An older version of OpenKnowledge had opened this folder. The changes it made here were set
        aside and are kept in{' '}
        <code className={PATH_CLASS} dir="ltr" translate="no">
          {path}
        </code>
        .
      </Trans>
    </UpgradeNotice>
  );
}

export function EarlierBrainsNotice() {
  const paths = useEarlierBrainsNotice();
  if (paths === undefined) return null;
  return (
    <UpgradeNotice testId="earlier-projects-notice" onDismiss={dismissEarlierBrainsNotice}>
      <Trans>
        An earlier OpenKnowledge brain for this folder is kept at <PathList paths={paths} />. Do not
        delete it.
      </Trans>
    </UpgradeNotice>
  );
}

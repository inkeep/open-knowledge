import { Trans } from '@lingui/react/macro';
import {
  HEADER_BANNER_CODE_CLASS,
  HEADER_BANNER_LINK_PROPS,
  HeaderBanner,
} from '@/components/HeaderBanner';
import { TextLink } from '@/components/ui/text-link';
import { dismissLegacyConflictNotice, useLegacyConflictNotice } from '@/lib/legacy-conflict-notice';
import { V0_DOCS_URL } from '@/lib/social-links';

const SAVED_CONFLICTS_DOCS_URL = `${V0_DOCS_URL}/reference/local-host-upgrade#conflicts-saved-by-an-earlier-version`;

export function LegacyConflictNotice() {
  const visible = useLegacyConflictNotice();
  if (!visible) return null;

  return (
    <HeaderBanner
      severity="info"
      testId="legacy-conflict-notice"
      onDismiss={dismissLegacyConflictNotice}
      actions={
        <TextLink external href={SAVED_CONFLICTS_DOCS_URL} {...HEADER_BANNER_LINK_PROPS}>
          <Trans>How to recover them</Trans>
        </TextLink>
      }
    >
      <Trans>
        This folder may still hold conflicts that an earlier version of OpenKnowledge left
        unresolved. Their text is kept in{' '}
        <code className={HEADER_BANNER_CODE_CLASS}>.openknowledge/local/conflicts.json</code> and{' '}
        <code className={HEADER_BANNER_CODE_CLASS}>
          .openknowledge/local/stale-external-writes.json
        </code>
        .
      </Trans>
    </HeaderBanner>
  );
}

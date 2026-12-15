import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import {
  dismissBrainCapacityWarning,
  useBrainCapacityWarningDismissed,
} from '@/lib/brain-capacity-dismissal';
import { useBrainCapacityNotice } from '@/lib/brain-capacity-notice';
import { useOpenBrainSettings } from '@/settings/open-brain-settings';

function OpenTrashAction() {
  const { t } = useLingui();
  const openBrainSettings = useOpenBrainSettings();
  return (
    <NoticeActionControl
      variant="outline"
      action={{ kind: 'page', label: t`Open trash`, onSelect: () => openBrainSettings('trash') }}
    />
  );
}

export function BrainCapacityBanner() {
  const notice = useBrainCapacityNotice();
  const warningDismissed = useBrainCapacityWarningDismissed();
  const [fullDismissed, setFullDismissed] = useState(false);
  const full = notice?.kind === 'full';
  if (fullDismissed && !full) setFullDismissed(false);
  if (notice === null) return null;
  if (notice.kind === 'full') {
    if (fullDismissed) return null;
    return (
      <HeaderBanner
        severity="destructive"
        testId="project-capacity-full-banner"
        actions={<OpenTrashAction />}
        onDismiss={() => setFullDismissed(true)}
      >
        <Trans>
          This brain is full. Keep this window open so you don't lose unsaved changes. Delete pages
          and empty the trash to free space, or start a new brain for more room.
        </Trans>
      </HeaderBanner>
    );
  }
  if (warningDismissed) return null;
  const { percent } = notice;
  return (
    <HeaderBanner
      severity="warning"
      testId="project-capacity-warning-banner"
      actions={<OpenTrashAction />}
      onDismiss={dismissBrainCapacityWarning}
    >
      <Trans>
        This brain is {percent}% full. To free space, delete pages you no longer need and empty the
        trash, or move new work to another brain.
      </Trans>
    </HeaderBanner>
  );
}

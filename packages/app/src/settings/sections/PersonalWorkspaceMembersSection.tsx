import { useLingui } from '@lingui/react/macro';
import { UsersIcon } from 'lucide-react';
import type { ReactElement } from 'react';
import { REASON_COPY } from '@/lib/reason-copy';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import {
  SettingsSearchBlock,
  SettingsSearchText,
  settingsSearchEntry,
} from '@/settings/search/settings-search';

type PersonalWorkspaceShare =
  | { readonly kind: 'move-to-team-workspace' }
  | { readonly kind: 'create-team-workspace'; readonly createTeamWorkspace: ReactElement };

export function PersonalWorkspaceMembersSection({
  share,
}: {
  readonly share: PersonalWorkspaceShare;
}) {
  const { t } = useLingui();
  return (
    <SettingsSearchBlock entry="members.personal">
      <SettingsEmpty
        align="start"
        icon={UsersIcon}
        title={<SettingsSearchText text={t(settingsSearchEntry('members.personal').label)} />}
        description={
          share.kind === 'move-to-team-workspace'
            ? t`This Personal workspace is just for you. To share a brain with others, move it to a Team workspace from the brain's settings.`
            : t(REASON_COPY.team_workspace_required())
        }
        action={share.kind === 'move-to-team-workspace' ? undefined : share.createTeamWorkspace}
      />
    </SettingsSearchBlock>
  );
}

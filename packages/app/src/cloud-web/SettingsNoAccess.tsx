import { Trans } from '@lingui/react/macro';
import { LockIcon } from 'lucide-react';
import { renderEntityName } from '@/components/entity-name';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { GoToHome } from './ShellUnavailablePage';

export type SettingsNoAccessReason = 'guest' | 'role';

export function SettingsNoAccess({
  reason,
  workspaceName,
  workspaceAlias,
}: {
  reason: SettingsNoAccessReason;
  workspaceName: string;
  workspaceAlias: string;
}) {
  const name = renderEntityName(workspaceName);
  return (
    <SettingsEmpty
      icon={LockIcon}
      title={<Trans>You don't have access to this page</Trans>}
      description={
        reason === 'guest' ? (
          <>
            <p>
              <Trans>You're a guest in {name}. You see only what's shared with you.</Trans>
            </p>
            <p className="mt-2">
              <Trans>
                To see this page, ask an owner or admin of {name} to add you as a member.
              </Trans>
            </p>
          </>
        ) : (
          <Trans>
            Your role in {name} doesn't include this page. Ask an owner or admin if you need it.
          </Trans>
        )
      }
      action={<GoToHome workspaceAlias={workspaceAlias} homeFallback="setup" />}
    />
  );
}

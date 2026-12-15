import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { HourglassIcon } from 'lucide-react';
import { useEffect } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import type { SettingUpAccess } from './brain-access';
import { classifySettingUpBrain } from './brain-setting-up-state';
import { preserveCurrentFocus, requestArrivalFocus } from './brain-switch';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { focusLeftOnShellPage } from './ShellPage';
import { ShellPageState } from './ShellPageState';
import { GoToHome } from './ShellUnavailablePage';
import { shellQueries } from './shell-data';
import { shellBrains } from './shell-lists';
import { usePresentedRoute } from './use-shell-location';
import { settingUpPollInterval } from './workspace-home-state';

export function BrainSettingUp({ access }: { access: SettingUpAccess }) {
  const { workspaceAlias, brainPath } = usePresentedRoute();
  const { id: brainId, workspaceId, name: brainName } = access.brain;
  const listing = useQuery({
    ...shellQueries(access.principalId).brains(workspaceId),
    refetchInterval: (read) => settingUpPollInterval(read.state.status === 'error'),
  });
  const readFailed = listing.status === 'error';
  const state = classifySettingUpBrain(
    listing.data === undefined ? null : shellBrains(listing.data),
    readFailed,
    brainId,
  );
  const recheckAfter =
    state.kind === 'recheck' ? (readFailed ? listing.errorUpdatedAt : listing.dataUpdatedAt) : null;
  useEffect(() => {
    if (recheckAfter === null) return;
    if (brainPath !== null && focusLeftOnShellPage()) requestArrivalFocus(brainPath);
    else preserveCurrentFocus(brainPath);
    void recheckBrainAccess();
  }, [recheckAfter, brainPath]);
  return (
    <>
      <ShellCachedLanguage />
      <ShellPageState
        icon={<HourglassIcon aria-hidden="true" />}
        arrivalPath={brainPath}
        announcement="status"
        title={renderLocalizedMessage(msg({ message: 'Setting up {brainName}' }), {
          brainName: renderEntityName(brainName),
        })}
        description={<Trans>This brain opens here by itself when it's ready.</Trans>}
      >
        <GoToHome workspaceAlias={workspaceAlias} homeFallback="account" />
      </ShellPageState>
    </>
  );
}

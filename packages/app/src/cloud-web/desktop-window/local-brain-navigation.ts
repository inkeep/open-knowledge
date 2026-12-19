import type { ThisMacArrival } from '@inkeep/openknowledge-core/shell-bridge';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { listedLocalBrain, thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { thisComputerLabel } from '@/lib/platform-labels';
import { openBrainSettingsFor, openShellPage, switchToBrain } from '../brain-switch';
import type { ShellRouter } from '../router';
import { LOCAL_BRAIN_SETTINGS_LANDING } from '../settings-sections';
import { THIS_COMPUTER_HOME_PATH, THIS_COMPUTER_SEGMENT } from '../this-computer-paths';
import { windowBridge } from './window-bridge';

function readTheListAgain(): Promise<void> {
  return readAgain(queryClient, { queryKey: thisComputerBrainsReadOptions().queryKey });
}

export interface LocalBrainSwitch {
  readonly brainId: string;
  readonly focus: 'stay' | 'heading' | 'files';
  readonly hash?: string;
  readonly keepsShownPage?: boolean;
}

export function switchToLocalBrain(router: ShellRouter, target: LocalBrainSwitch): Promise<void> {
  return switchToBrain(router, {
    workspace: THIS_COMPUTER_SEGMENT,
    brain: target.brainId,
    name: listedLocalBrain(target.brainId)?.name ?? '',
    refreshBrains: readTheListAgain,
    focus: target.focus,
    keepsShownPage: target.keepsShownPage,
    ...(target.hash === undefined ? {} : { hash: target.hash }),
  });
}

export const DELETE_BRAIN_HASH = '#delete-brain';

export function goToDeleteLocalBrain(router: ShellRouter, brainId: string): Promise<void> {
  return switchToLocalBrain(router, { brainId, focus: 'heading', hash: DELETE_BRAIN_HASH });
}

export function forgetDeleteLocalBrainRequest(router: ShellRouter): Promise<void> {
  const { pathname, searchStr } = router.state.location;
  return router.navigate({
    href: `${pathname}${searchStr}`,
    replace: true,
    state: (shown) => shown,
  });
}

export function goToThisComputerHome(router: ShellRouter, arrival?: ThisMacArrival): Promise<void> {
  return openShellPage(router, {
    name: thisComputerLabel(windowBridge().platform),
    arrivalPath: THIS_COMPUTER_HOME_PATH,
    focus: 'heading',
    navigate: () =>
      router.navigate({
        to: '/this-device/',
        ...(arrival === undefined
          ? {}
          : { state: (previous) => ({ ...previous, thisMacArrival: arrival }) }),
      }),
  });
}

export function goToLocalBrainSettings(router: ShellRouter, brainId: string): Promise<void> {
  return openBrainSettingsFor(
    router,
    {
      workspace: THIS_COMPUTER_SEGMENT,
      brain: brainId,
      name: listedLocalBrain(brainId)?.name ?? '',
      refreshBrains: readTheListAgain,
    },
    LOCAL_BRAIN_SETTINGS_LANDING,
  );
}

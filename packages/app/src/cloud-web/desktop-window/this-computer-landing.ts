import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { requestArrivalFocus } from '../brain-switch';
import type { ShellRouter } from '../router';
import { readShellQuery } from '../shell-data';
import { localBrainPath, THIS_COMPUTER_HOME_PATH } from '../this-computer-paths';
import { brainAvailabilityShape } from '../this-mac-brain-availability';
import { listedByRecent } from '../use-this-computer-brains';

export function lastOpenedReadyLocalBrain(
  brains: readonly LocalListedBrain[],
): LocalListedBrain | null {
  const ready = listedByRecent(brains).find(
    ({ brain, lastOpenedAt }) =>
      lastOpenedAt !== null && brainAvailabilityShape(brain.availability).opensNow,
  );
  return ready?.brain ?? null;
}

export async function readThisComputerLanding(): Promise<string | null> {
  const brains = await readShellQuery(thisComputerBrainsReadOptions()).catch(() => null);
  return brains === null ? null : (lastOpenedReadyLocalBrain(brains)?.id ?? null);
}

export async function navigateToThisComputerLanding(router: ShellRouter): Promise<void> {
  const brainId = await readThisComputerLanding();
  requestArrivalFocus(brainId === null ? THIS_COMPUTER_HOME_PATH : localBrainPath(brainId));
  if (brainId === null) await router.navigate({ to: '/this-device/', replace: true });
  else await router.navigate({ to: '/this-device/$brainId/', params: { brainId }, replace: true });
}

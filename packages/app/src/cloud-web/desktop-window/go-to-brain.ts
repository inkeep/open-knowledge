import type { BrainIdentity } from '@inkeep/openknowledge-core/names';
import type { BrainDestination } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';
import { queryClient } from '@/lib/data/query-client';
import {
  type NavigationOrder,
  openShellPage,
  switchToBrain,
  takePlaceInNavigationOrder,
} from '../brain-switch';
import type { ShellRouter } from '../router';
import { shellQueries } from '../shell-data';
import { cloudBrainPath } from '../this-computer-paths';
import { arrivalHash, cloudBrainSearch, finishArrival, prepareArrival } from './brain-arrival';
import { type CloudBrainIdentity, classifyCloudBrain } from './brain-route';
import { switchToLocalBrain } from './local-brain-navigation';

export interface BrainArrival {
  readonly focus: 'stay' | 'heading' | 'files';
  readonly destination?: BrainDestination;
}

function goToCloudBrainByIdentity(
  router: ShellRouter,
  brain: CloudBrainIdentity,
  destination: BrainDestination | undefined,
  order: NavigationOrder,
): Promise<void> {
  return openShellPage(
    router,
    {
      name: t`a brain`,
      arrivalPath: cloudBrainPath(brain.brainId),
      focus: 'heading',
      navigate: () =>
        router.navigate({
          to: '/cloud_brain/$brainId',
          params: { brainId: brain.brainId },
          search: cloudBrainSearch(brain, destination),
        }),
    },
    order.attempt(),
  );
}

export async function goToBrain(
  router: ShellRouter,
  brain: BrainIdentity,
  { focus, destination }: BrainArrival,
): Promise<void> {
  const hash = arrivalHash(brain, destination);
  const at = hash === undefined ? { keepsShownPage: true } : { hash };
  if (brain.host === 'device') {
    prepareArrival(brain, destination);
    await switchToLocalBrain(router, { brainId: brain.brainId, focus, ...at });
    finishArrival(brain, destination);
    return;
  }
  const order = takePlaceInNavigationOrder(router);
  const arrival = await classifyCloudBrain(brain);
  if (order.superseded()) return;
  if (arrival.kind !== 'shown') {
    await goToCloudBrainByIdentity(router, brain, destination, order);
    return;
  }
  const shown = arrival.brain;
  prepareArrival(brain, destination);
  await switchToBrain(
    router,
    {
      workspace: shown.workspace,
      brain: shown.brain,
      name: shown.name,
      refreshBrains: () =>
        queryClient.invalidateQueries({
          queryKey: shellQueries(shown.accountId).brains(shown.workspaceId).queryKey,
        }),
      focus,
      ...at,
      onAccepted: () => finishArrival(brain, destination),
    },
    order.attempt(),
  );
}

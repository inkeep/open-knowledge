import { brainIdOnWire } from '@inkeep/openknowledge-core/names';
import { connectBrainApi } from '@/lib/brain-api-support';
import { isShownLocalBrain } from '@/lib/brain-scope';
import type { DeviceBrainRef } from '@/lib/data/clients/clients';
import { endedScopeRefusal, takeBrainRequestScope } from '@/lib/public-api-client';
import type { BrainSettingsPlace } from './settings-root';

export function folderBrainSettingsPlace(brain: DeviceBrainRef): BrainSettingsPlace {
  const requireShownBrain = () => {
    if (window.okDesktop && !isShownLocalBrain(brain)) throw endedScopeRefusal();
  };
  return {
    brain,
    connect: async (_identity, closingPage) => {
      requireShownBrain();
      const { api } = await connectBrainApi('except-outputs', {
        scope: takeBrainRequestScope(),
        closingPage,
        beforeSend: requireShownBrain,
      });
      return { api, brainId: brainIdOnWire(brain) };
    },
  };
}

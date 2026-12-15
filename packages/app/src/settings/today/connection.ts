import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { connectBrainApi } from '@/lib/brain-api-support';
import type { BrainSettingsPlace, ConnectBrain } from '@/settings/root/settings-root';

const connectWindowBrain: ConnectBrain = async (_brain, closingPage) => {
  const { brainId, api } = await connectBrainApi('except-outputs', { closingPage });
  return { api, brainId };
};

export function windowSettingsPlace(): BrainSettingsPlace {
  return {
    brain: { host: 'device', brainId: LOCAL_BRAIN_ALIAS as DeviceBrainId },
    connect: connectWindowBrain,
  };
}

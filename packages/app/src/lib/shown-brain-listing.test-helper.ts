import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { onTestFinished } from 'vitest';
import { enterBrain } from './brain-scope';
import type { DeviceBrainRef } from './data/clients/clients';
import { queryClient } from './data/query-client';
import { thisComputerBrainsReadOptions } from './data/this-computer-brains';

const LISTED_BRAINS_KEY = thisComputerBrainsReadOptions().queryKey;

export interface ListedLocalBrain {
  readonly brain: DeviceBrainRef;
  readonly server: string;
  readonly name: string;
  readonly folder: string | null;
}

export function enterListedBrain({ name, folder, ...entry }: ListedLocalBrain): void {
  const listed: LocalListedBrain = {
    id: entry.brain.brainId,
    name,
    description: '',
    lastOpenedAt: null,
    createdAt: null,
    folder,
    availability: { kind: 'available' },
  };
  queryClient.setQueryData(LISTED_BRAINS_KEY, (brains = []) => [
    ...brains.filter((brain) => brain.id !== listed.id),
    listed,
  ]);
  onTestFinished(() => {
    queryClient.setQueryData(LISTED_BRAINS_KEY, (brains = []) =>
      brains.filter((brain) => brain !== listed),
    );
  });
  enterBrain(entry);
}

import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  PAGE_LIMIT_MAX,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import { type QueryClient, type QueryFunctionContext, queryOptions } from '@tanstack/react-query';
import type { ReadAgainSignals } from './clients/clients';
import { clients } from './clients/installed-clients';
import { queryClient } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import { readAgain } from './read-again';

const THIS_COMPUTER_BRAINS_KEY = [DEVICE_ROOT, 'brains'] as const;

// precedent #project-scope-as-one-unit app-wide: the clients whose signals already make this page read the list again, one subscription for every reader.
let signalsReadingTheList: ReadAgainSignals | null = null;

function readTheListAgainOnSignals(client: QueryClient): void {
  const { signals } = clients();
  if (signalsReadingTheList === signals) return;
  signalsReadingTheList = signals;
  signals.subscribe((signal) => {
    if (signal === 'brains' || signal === 'resync')
      void readAgain(client, { queryKey: THIS_COMPUTER_BRAINS_KEY });
  });
}

async function listThisComputersBrains({
  client,
  signal,
}: QueryFunctionContext): Promise<readonly LocalListedBrain[]> {
  readTheListAgainOnSignals(client);
  const { thisComputer } = clients();
  if (thisComputer === null) throw new Error('This page has no computer to list brains from.');
  const { api } = thisComputer;
  const brains: LocalListedBrain[] = [];
  let answered = false;
  const pages = paginate(
    async (input) => {
      const page = await api.brains.list(input, { signal });
      answered = true;
      return page;
    },
    { limit: PAGE_LIMIT_MAX },
  );
  try {
    for await (const brain of pages) brains.push(brain);
  } catch (error) {
    if (!answered || signal.aborted || !noAnswerFromThisComputer(error)) throw error;
    throw new Error('This computer answered part of its list of brains, then stopped answering.', {
      cause: error,
    });
  }
  return brains;
}

export function listedLocalBrains(): readonly LocalListedBrain[] | undefined {
  return queryClient.getQueryData(thisComputerBrainsReadOptions().queryKey);
}

export function listedLocalBrain(brainId: string): LocalListedBrain | null {
  return listedLocalBrains()?.find((brain) => brain.id === brainId) ?? null;
}

export function thisComputerBrainsReadOptions() {
  return queryOptions({
    queryKey: THIS_COMPUTER_BRAINS_KEY,
    queryFn: listThisComputersBrains,
    networkMode: 'always',
    refetchOnWindowFocus: 'always',
    gcTime: Number.POSITIVE_INFINITY,
  });
}

export function noAnswerFromThisComputer(error: unknown): boolean {
  const { source, kind } = classifyPublicApiError(error);
  const neverSent = source === 'client' && kind === 'internal';
  const connectionFailed = source === 'transport' && kind === 'network';
  return neverSent || connectionFailed;
}

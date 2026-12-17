import type { BrainRef } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { getCollaborationBrainId, subscribeBrowserBrain } from '../brain-capabilities';
import { connectPublicApi } from '../public-api-client';
import { patchCachedReads } from './cached-reads';
import { clients, configuredClients } from './clients/installed-clients';
import { queryClient } from './query-client';
import { readAgain } from './read-again';
import { settingsKeys } from './settings-keys';
import { thisComputerBrainsReadOptions } from './this-computer-brains';

type OpenedBrain = PublicApiOutputs['me']['brains']['markOpened'];
type ListedBrains = PublicApiOutputs['brains']['list'];

function recordOpened<TAnswer>(
  send: () => Promise<TAnswer>,
  list?: QueryKey,
  store?: (answer: TAnswer) => Promise<void>,
): void {
  void send().then(
    async (answer) => {
      await store?.(answer);
      if (list !== undefined) void readAgain(queryClient, { queryKey: list });
    },
    () => undefined,
  );
}

function storeOpened(accountId: string, opened: OpenedBrain): Promise<void> {
  return patchCachedReads<ListedBrains>(
    queryClient,
    settingsKeys(accountId).brainLists(),
    (listed) => ({
      ...listed,
      items: listed.items.map((item) =>
        item.id === opened.brainId ? { ...item, lastOpenedAt: opened.lastOpenedAt } : item,
      ),
    }),
  );
}

export function recordBrainOpened(brain: BrainRef): void {
  const { brainId } = brain;
  if (brain.host === 'cloud') {
    const { accountId } = brain.account;
    recordOpened(
      async () => configuredClients().account(brain.account).api.me.brains.markOpened({ brainId }),
      settingsKeys(accountId).brains(brain.workspaceId),
      (opened) => storeOpened(accountId, opened),
    );
    return;
  }
  recordOpened(
    async () => clients().thisComputer?.brain(brain).api.me.brains.markOpened({ brainId }),
    thisComputerBrainsReadOptions().queryKey,
  );
}

export function useRecordFirstOpen(brain: BrainRef | undefined): void {
  const recorded = useRef(false);
  useEffect(() => {
    if (brain === undefined || recorded.current) return;
    recorded.current = true;
    recordBrainOpened(brain);
  }, [brain]);
}

export function recordPageBrainOpened(): void {
  const stop = subscribeBrowserBrain(sendWhenNamed);
  function sendWhenNamed() {
    const brainId = getCollaborationBrainId(false);
    if (brainId === undefined) return;
    stop();
    recordOpened(async () =>
      (await connectPublicApi({ validation: 'full' }))?.me.brains.markOpened({ brainId }),
    );
  }
  sendWhenNamed();
}

import {
  type BrainIdentity,
  brainKey,
  identityOf,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainCreateCheckRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useSyncExternalStore } from 'react';
import { CreateBrainDialog } from '@/components/CreateBrainDialog';
import { type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import type { ShellPlace } from '../shell-place-state';
import { usePresentedRoute } from '../use-shell-location';
import { createBrainInWindow, openBrainInside } from './new-brain';
import { localBrainsBridge, windowBridge } from './window-bridge';

// precedent #project-scope-as-one-unit app-wide: whether this window's one New brain dialog is open, which a brain switch leaves as it is.
let dialogOpen = false;
const listeners = new Set<() => void>();

function setDialogOpen(next: boolean): void {
  if (dialogOpen === next) return;
  dialogOpen = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readDialogOpen(): boolean {
  return dialogOpen;
}

export function openNewBrainDialog(): void {
  setDialogOpen(true);
}

function checkCreate(request: BrainCreateCheckRequest) {
  return localBrainsBridge().checkCreate(request);
}

type ShownCloudBrain = Extract<ShownBrain, { kind: 'cloud' }>;

function shownCloudBrain(place: ShellPlace, shown: ShownBrain | null): ShownCloudBrain | null {
  return place.kind === 'project' && shown?.kind === 'cloud' ? shown : null;
}

function shownBrainIdentity(
  place: ShellPlace,
  cloud: ShownCloudBrain | null,
): BrainIdentity | null {
  if (place.kind === 'local-brain') {
    const brainId = parseDeviceBrainId(place.brainId);
    return brainId === undefined ? null : { host: 'device', brainId };
  }
  return cloud === null ? null : identityOf(cloud.brain);
}

export function NewBrainDialogHost() {
  const router = useRouter();
  const open = useSyncExternalStore(subscribe, readDialogOpen, readDialogOpen);
  const { place } = usePresentedRoute();
  const cloud = shownCloudBrain(place, useShownBrain());
  const listed = useQuery({ ...thisComputerBrainsReadOptions(), enabled: open }).data;
  useEffect(() => subscribeLocalMenuAction(['new-project'], openNewBrainDialog), []);
  return (
    <CreateBrainDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setDialogOpen(false);
      }}
      bridge={windowBridge()}
      checkCreate={checkCreate}
      createBrain={(input) => createBrainInWindow(router, input)}
      shownBrain={shownBrainIdentity(place, cloud)}
      brainName={(brain) =>
        brain.host === 'device'
          ? (listed?.find((local) => local.id === brain.brainId)?.name ?? null)
          : cloud !== null && brainKey(identityOf(cloud.brain)) === brainKey(brain)
            ? cloud.name
            : null
      }
      openBrain={(inside) => void openBrainInside(router, inside)}
    />
  );
}

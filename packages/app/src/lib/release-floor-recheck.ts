import {
  type CloudReleaseFloorVerdict,
  isAppUpdateRequired,
  reportAppUpdateRequired,
} from '@/lib/app-update-required';
import { clients } from '@/lib/data/clients/installed-clients';

export async function readEndpointReleaseFloor(
  signal: AbortSignal,
): Promise<CloudReleaseFloorVerdict> {
  const thisComputer = clients().thisComputer;
  if (thisComputer === null) return { kind: 'supported' };
  const release = await thisComputer.api.cloudRelease.get(undefined, { signal });
  switch (release.kind) {
    case 'current':
      return { kind: 'supported' };
    case 'outdated':
      return {
        kind: 'outdated',
        reason: {
          source: 'release-floor',
          appVersion: release.appVersion,
          minAppVersion: release.minAppVersion,
        },
      };
    case 'unavailable':
    case 'unknown':
      return { kind: 'unknown' };
  }
}

// precedent #project-scope-as-one-unit app-wide: the release floor belongs to this app build, not the open brain
let floorRecheck: Promise<void> | null = null;

export function recheckReleaseFloorAfterUnreadableAnswer(): Promise<void> {
  if (floorRecheck !== null) return floorRecheck;
  if (isAppUpdateRequired()) return Promise.resolve();
  floorRecheck = readEndpointReleaseFloor(new AbortController().signal)
    .then(
      (verdict) => {
        if (verdict.kind === 'outdated') reportAppUpdateRequired(verdict.reason);
      },
      (error: unknown) => {
        console.warn('[release-floor] the check after an unreadable answer failed', error);
      },
    )
    .finally(() => {
      floorRecheck = null;
    });
  return floorRecheck;
}

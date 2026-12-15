import {
  cloudReleaseMismatch,
  type FetchLike,
  readCloudRelease,
} from '@inkeep/openknowledge-core/cloud-constants';
import { useSyncExternalStore } from 'react';

export type CloudReleaseFloorReason = {
  readonly source: 'release-floor';
  readonly appVersion: string;
  readonly minAppVersion: string;
};

export type AppUpdateRequiredReason =
  | {
      readonly source: 'client-outdated';
      readonly appVersion: string | undefined;
    }
  | CloudReleaseFloorReason
  | {
      readonly source: 'http-refusal';
      readonly appVersion: string | undefined;
      readonly minAppVersion: string;
    };

export type CloudReleaseFloorVerdict =
  | {
      readonly kind: 'outdated';
      readonly reason: CloudReleaseFloorReason;
    }
  | { readonly kind: 'supported' }
  | { readonly kind: 'unknown' };

// precedent #project-scope-as-one-unit app-wide: the page's bundle version and the deployment's floor do not change with the project, so the latch ends only with a reload or an update.
let required = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeAppUpdateRequired(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): boolean {
  return required;
}

export function reportAppUpdateRequired(reason: AppUpdateRequiredReason): void {
  if (required) return;
  required = true;
  console.warn(JSON.stringify({ event: 'ok-app-update-required', ...reason }));
  notify();
}

export function isAppUpdateRequired(): boolean {
  return required;
}

export function useAppUpdateRequired(): boolean {
  return useSyncExternalStore(subscribeAppUpdateRequired, snapshot, snapshot);
}

export function resetAppUpdateRequiredForTests(): void {
  required = false;
  notify();
}

export async function readCloudReleaseFloor(
  origin: string | undefined,
  appVersion: string | undefined,
  signal: AbortSignal,
  fetchImpl?: FetchLike,
): Promise<CloudReleaseFloorVerdict> {
  if (origin === undefined || appVersion === undefined) return { kind: 'supported' };
  const read = await readCloudRelease(origin, {
    signal,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  if (read.kind === 'aborted') return { kind: 'unknown' };
  if (read.kind === 'unread') {
    console.warn(JSON.stringify({ event: 'ok-cloud-release-floor-unread', reason: read.reason }));
    return { kind: 'unknown' };
  }
  const { minAppVersion } = read.release;
  if (minAppVersion === null || cloudReleaseMismatch(read.release, appVersion) !== 'update-desktop')
    return { kind: 'supported' };
  return { kind: 'outdated', reason: { source: 'release-floor', appVersion, minAppVersion } };
}

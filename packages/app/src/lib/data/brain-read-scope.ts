import {
  type AccountKey,
  type BrainKey,
  brainKey,
  type LoneFileDigest,
  type PlaceKey,
} from '@inkeep/openknowledge-core/names';
import type { QueryKey } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { publicApiBrainId } from '@/lib/brain-capabilities';
import { type PageBrain, pageBrain, subscribePageBrain } from '@/lib/storage-scope';
import { operationQueryKey } from './operation-key';
import { accountRoot, DEVICE_ROOT } from './query-roots';

export type BrainReadRoot =
  | readonly [AccountKey]
  | readonly [PlaceKey, BrainKey | 'no-brain']
  | readonly [PlaceKey, 'lone-file', LoneFileDigest];

export interface BrainReadScope {
  readonly root: BrainReadRoot;
  readonly brainId: string | null;
}

const NO_BRAIN_ROOT: BrainReadRoot = [DEVICE_ROOT, 'no-brain'];

function readRootOf(brain: PageBrain | undefined): BrainReadRoot {
  switch (brain?.kind) {
    case undefined:
      return NO_BRAIN_ROOT;
    case 'cloud':
      return [accountRoot(brain.brain.account)];
    case 'local':
      return [DEVICE_ROOT, brainKey(brain.brain)];
    case 'lone-file':
      return [DEVICE_ROOT, 'lone-file', brain.digest];
  }
}

function sameRoot(left: BrainReadRoot, right: BrainReadRoot): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

// precedent #project-scope-as-one-unit app-wide: the root last handed to React, recomputed from the page's brain on every read.
let shownRoot: BrainReadRoot = NO_BRAIN_ROOT;

function pageReadRoot(): BrainReadRoot {
  const root = readRootOf(pageBrain());
  if (!sameRoot(root, shownRoot)) shownRoot = root;
  return shownRoot;
}

export function useBrainReadScope(): BrainReadScope {
  const root = useSyncExternalStore(subscribePageBrain, pageReadRoot, pageReadRoot);
  const brainId = useSyncExternalStore(subscribePageBrain, publicApiBrainId, publicApiBrainId);
  return { root, brainId };
}

export function brainReadKey(
  scope: BrainReadScope,
  path: readonly string[],
  input: unknown,
): QueryKey {
  return [...scope.root, ...operationQueryKey(path, input)];
}

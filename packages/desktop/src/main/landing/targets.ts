import { type CloudBrainAddress, cloudBrainAddressOf } from '@inkeep/openknowledge-core';
import {
  type BrainIdentity,
  brainKey,
  type CloudPlaceRef,
  identityOf,
  type PlaceRef,
  placeKey,
  placeOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowTarget, WindowView } from '@inkeep/openknowledge-core/shell-bridge';

export function folderUnreadableTarget(folder: string): WindowTarget {
  return { kind: 'this-mac-home', arrival: { kind: 'folder-unreadable', folder } };
}

export function folderNotABrainTarget(folder: string): WindowTarget {
  return { kind: 'this-mac-home', arrival: { kind: 'folder-not-a-brain', folder } };
}

export type WindowPlacement =
  | {
      readonly kind: 'brain';
      readonly brain: BrainIdentity;
      readonly place: PlaceRef | null;
      readonly path?: string;
      readonly currentPath?: string;
      readonly aliases?: readonly string[];
    }
  | { readonly kind: 'home'; readonly place: PlaceRef }
  | {
      readonly kind: 'elsewhere';
      readonly place: PlaceRef | null;
      readonly brainAddress?: CloudBrainAddress;
      readonly shownAddress?: CloudBrainAddress;
      readonly settings?: true;
    };

const THIS_COMPUTER: PlaceRef = { host: 'device' };

export function placementOfView(view: WindowView): WindowPlacement {
  switch (view.kind) {
    case 'brain':
      return {
        kind: 'brain',
        brain: identityOf(view.brain),
        place: placeOf(view.brain),
        ...(view.path === undefined ? {} : { path: view.path }),
        ...(view.currentPath === undefined ? {} : { currentPath: view.currentPath }),
      };
    case 'signed-out-cloud-brain':
      return { kind: 'brain', brain: view.brain, place: null };
    case 'home':
      return { kind: 'home', place: view.place };
    case 'other':
      return {
        kind: 'elsewhere',
        place: view.place,
        ...(view.waitsForBrain === undefined ? {} : { brainAddress: view.waitsForBrain }),
        ...(view.showsBrainAt === undefined ? {} : { shownAddress: view.showsBrainAt }),
        ...(view.settings === undefined ? {} : { settings: view.settings }),
      };
  }
}

function noticePlace(target: Extract<WindowTarget, { kind: 'notice' }>): CloudPlaceRef {
  return { host: 'cloud', account: target.account, workspaceId: target.workspaceId };
}

export function placementOfTarget(target: WindowTarget | null): WindowPlacement {
  if (target === null) return { kind: 'elsewhere', place: null };
  switch (target.kind) {
    case 'brain':
      return { kind: 'brain', brain: target.brain, place: null };
    case 'notice':
      return target.brainId === null
        ? { kind: 'elsewhere', place: noticePlace(target) }
        : {
            kind: 'brain',
            brain: { host: 'cloud', server: target.account.server, brainId: target.brainId },
            place: noticePlace(target),
          };
    case 'home':
      return { kind: 'home', place: target.place };
    case 'settings':
      return { kind: 'elsewhere', place: null };
    case 'cloud-page': {
      const brainAddress = cloudBrainAddressOf(target);
      return {
        kind: 'elsewhere',
        place: null,
        ...(brainAddress === undefined ? {} : { brainAddress }),
      };
    }
    case 'this-mac-home':
      return { kind: 'home', place: THIS_COMPUTER };
  }
}

export function isAtAddress(
  placement: WindowPlacement,
  address: CloudBrainAddress | undefined,
): boolean {
  if (address === undefined) return false;
  switch (placement.kind) {
    case 'brain':
      return (
        placement.brain.host === 'cloud' &&
        placement.brain.server === address.server &&
        (placement.path === address.path ||
          placement.currentPath === address.path ||
          placement.aliases?.includes(address.path) === true)
      );
    case 'home':
      return false;
    case 'elsewhere':
      return (
        sameAddress(placement.brainAddress, address) || sameAddress(placement.shownAddress, address)
      );
  }
}

export function reportsAddress(
  placement: WindowPlacement,
  address: CloudBrainAddress | undefined,
): boolean {
  if (address === undefined) return false;
  if (placement.kind === 'elsewhere') return sameAddress(placement.shownAddress, address);
  return (
    placement.kind === 'brain' &&
    (placement.path === address.path || placement.currentPath === address.path)
  );
}

export function sameAddress(
  a: CloudBrainAddress | undefined,
  b: CloudBrainAddress | undefined,
): boolean {
  return a !== undefined && b !== undefined && a.server === b.server && a.path === b.path;
}

export function sameBrain(a: BrainIdentity, b: BrainIdentity): boolean {
  return brainKey(a) === brainKey(b);
}

export function samePlace(a: PlaceRef | null, b: PlaceRef | null): boolean {
  return a !== null && b !== null && placeKey(a) === placeKey(b);
}

function samePlaceOrNone(a: PlaceRef | null, b: PlaceRef | null): boolean {
  return a === null || b === null ? a === b : placeKey(a) === placeKey(b);
}

export function samePlacement(a: WindowPlacement, b: WindowPlacement): boolean {
  switch (a.kind) {
    case 'brain':
      return b.kind === 'brain' && sameBrain(a.brain, b.brain) && samePlaceOrNone(a.place, b.place);
    case 'home':
      return b.kind === 'home' && placeKey(a.place) === placeKey(b.place);
    case 'elsewhere':
      return (
        b.kind === 'elsewhere' &&
        samePlaceOrNone(a.place, b.place) &&
        a.brainAddress?.server === b.brainAddress?.server &&
        a.brainAddress?.path === b.brainAddress?.path &&
        a.shownAddress?.server === b.shownAddress?.server &&
        a.shownAddress?.path === b.shownAddress?.path &&
        a.settings === b.settings
      );
  }
}

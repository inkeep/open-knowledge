import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, t } from '@lingui/core/macro';
import { createElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { subscribeDocumentIndex } from '@/editor/page-list-cache';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { currentRoute, subscribeRoute } from './app-route';
import { assetFileName } from './asset-file-name';
import { registerBrainScopeReset } from './brain-scope';
import { hashFromDocOrArtifactName, isSameHash, subscribeHashWrites } from './doc-hash';

export const FOLLOWED_RENAME_TOAST_ID = 'followed-rename';

let heldAddress: string | null = null;

export function beginFollowingRename(fromDocumentPath: string): void {
  heldAddress = hashFromDocOrArtifactName(fromDocumentPath);
  watchNavigationWhileHolding();
}

export function endFollowingRename(): void {
  forgetWhenAddressChanged();
}

export function holdsAddressOfFollowedRename(route: string): boolean {
  return heldAddress !== null && isSameHash(route, heldAddress);
}

function forget(): void {
  heldAddress = null;
  watchNavigationWhileHolding();
}

function forgetWhenAddressChanged(): void {
  if (heldAddress !== null && !isSameHash(currentRoute(), heldAddress)) forget();
}

export interface AwaitedListedAddress {
  readonly route: string;
  readonly stop: () => void;
}

let awaitedListedAddress: AwaitedListedAddress | null = null;

export function forgetAwaitedListedAddress(): void {
  awaitedListedAddress?.stop();
  awaitedListedAddress = null;
  watchNavigationWhileHolding();
}

export function stillAwaits(write: AwaitedListedAddress): boolean {
  return awaitedListedAddress === write;
}

export function holdsAddressAwaitingListing(route: string): boolean {
  return awaitedListedAddress?.route === route;
}

export function writeAddressOnceListed(
  hashOf: () => string | null,
  write: (hash: string) => void,
): AwaitedListedAddress | null {
  forgetAwaitedListedAddress();
  const listed = hashOf();
  if (listed !== null) {
    write(listed);
    return null;
  }
  const routeWhenAsked = currentRoute();
  const stop = subscribeDocumentIndex(() => {
    if (currentRoute() !== routeWhenAsked) {
      forgetAwaitedListedAddress();
      return;
    }
    const hash = hashOf();
    if (hash === null) return;
    forgetAwaitedListedAddress();
    write(hash);
  });
  const awaited = { route: routeWhenAsked, stop };
  awaitedListedAddress = awaited;
  watchNavigationWhileHolding();
  return awaited;
}

function folderOf(documentPath: string): string {
  const slash = documentPath.lastIndexOf('/');
  return slash < 0 ? '' : documentPath.slice(0, slash);
}

export function followedRenameNotice(fromDocumentPath: string, toDocumentPath: string) {
  const toFolder = folderOf(toDocumentPath);
  if (folderOf(fromDocumentPath) === toFolder)
    return renderLocalizedMessage(msg({ message: 'Renamed to {0}' }), {
      0: renderEntityName(assetFileName(toDocumentPath)),
    });
  if (toFolder === '') return t`Moved to the top level`;
  return renderLocalizedMessage(msg({ message: 'Moved to {toDocumentPath}' }), {
    toDocumentPath: createElement(
      'code',
      { dir: 'auto', translate: 'no' },
      escapeNameForDisplay(toDocumentPath),
    ),
  });
}

function forgetOnNavigation(): void {
  forgetWhenAddressChanged();
  forgetAwaitedListedAddress();
}

let stopWatchingNavigation: (() => void) | null = null;

function watchNavigationWhileHolding(): void {
  if (heldAddress === null && awaitedListedAddress === null) {
    stopWatchingNavigation?.();
    stopWatchingNavigation = null;
    return;
  }
  if (stopWatchingNavigation !== null) return;
  const stopHashWrites = subscribeHashWrites(forgetOnNavigation);
  const stopRoute = typeof window !== 'undefined' ? subscribeRoute(forgetOnNavigation) : () => {};
  stopWatchingNavigation = () => {
    stopHashWrites();
    stopRoute();
  };
}

registerBrainScopeReset(() => {
  forget();
  forgetAwaitedListedAddress();
});

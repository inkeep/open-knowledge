import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, t } from '@lingui/core/macro';
import { createElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import type { DocumentIndex } from '@/editor/document-index';
import type { TabOpenDisposition } from '@/editor/editor-panes';
import { currentDocumentIndex, subscribeDocumentIndex } from '@/editor/page-list-cache';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { currentRoute, subscribeRoute } from './app-route';
import { assetFileName } from './asset-file-name';
import { registerBrainScopeReset } from './brain-scope';
import {
  docPathFromHash,
  filePathToDocName,
  hashFromListedDoc,
  isSameHash,
  pushHashWithoutNavigation,
  subscribeHashWrites,
} from './doc-hash';

export const FOLLOWED_RENAME_TOAST_ID = 'followed-rename';

let heldAddress: string | null = null;

function addressShowing(docName: string): string | null {
  const route = currentRoute();
  const path = docPathFromHash(route);
  return path !== null && filePathToDocName(path) === docName ? route : null;
}

export function beginFollowingRename(fromDocName: string, index: DocumentIndex): void {
  heldAddress = hashFromListedDoc(index, fromDocName) ?? addressShowing(fromDocName);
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
  readonly docName: string;
  readonly route: string;
  readonly stop: () => void;
}

let awaitedListedAddress: AwaitedListedAddress | null = null;

export function forgetAwaitedListedAddress(): void {
  awaitedListedAddress?.stop();
  awaitedListedAddress = null;
  watchNavigationWhileHolding();
}

export function awaitsListedAddressOf(docName: string): boolean {
  return awaitedListedAddress?.docName === docName;
}

export function stillAwaits(write: AwaitedListedAddress): boolean {
  return awaitedListedAddress === write;
}

export function holdsAddressAwaitingListing(route: string): boolean {
  return awaitedListedAddress?.route === route;
}

export function writeAddressOnceListed<T extends string>(
  docName: string,
  hashOf: (index: DocumentIndex) => T | null,
  write: (hash: T) => void,
  stillWanted: () => boolean = () => true,
): AwaitedListedAddress | null {
  forgetAwaitedListedAddress();
  const listed = hashOf(currentDocumentIndex());
  if (listed !== null) {
    write(listed);
    return null;
  }
  const routeWhenAsked = currentRoute();
  const stop = subscribeDocumentIndex(() => {
    if (currentRoute() !== routeWhenAsked || !stillWanted()) {
      forgetAwaitedListedAddress();
      return;
    }
    const hash = hashOf(currentDocumentIndex());
    if (hash === null) return;
    forgetAwaitedListedAddress();
    write(hash);
  });
  const awaited = { docName, route: routeWhenAsked, stop };
  awaitedListedAddress = awaited;
  watchNavigationWhileHolding();
  return awaited;
}

export function pushDocumentAddressOnceListed(
  docName: string,
  disposition: TabOpenDisposition,
): void {
  writeAddressOnceListed(
    docName,
    (index) => hashFromListedDoc(index, docName),
    (hash) => pushHashWithoutNavigation(hash, disposition),
  );
}

function folderOf(docName: string): string {
  const slash = docName.lastIndexOf('/');
  return slash < 0 ? '' : docName.slice(0, slash);
}

export function followedRenameNotice(fromDocName: string, toDocName: string) {
  const toFolder = folderOf(toDocName);
  if (folderOf(fromDocName) === toFolder)
    return renderLocalizedMessage(msg({ message: 'Renamed to {0}' }), {
      0: renderEntityName(assetFileName(toDocName)),
    });
  if (toFolder === '') return t`Moved to the top level`;
  return renderLocalizedMessage(msg({ message: 'Moved to {toDocName}' }), {
    toDocName: createElement(
      'code',
      { dir: 'auto', translate: 'no' },
      escapeNameForDisplay(toDocName),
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

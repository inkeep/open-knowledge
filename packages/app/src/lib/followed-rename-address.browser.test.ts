import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { showSoleDocument } from '@/editor/page-list-cache';
import { pushRoute, subscribeRoute } from './app-route';
import { hashFromDocPath, hashFromListedDoc, pushHashWithoutNavigation } from './doc-hash';
import {
  beginFollowingRename,
  endFollowingRename,
  forgetAwaitedListedAddress,
  holdsAddressAwaitingListing,
  holdsAddressOfFollowedRename,
  writeAddressOnceListed,
} from './followed-rename-address';

const startUrl = window.location.href;
const listing = documentIndexOf(
  new Map([['notes/roadmap', storedDocumentPath('notes/roadmap.mdx')]]),
  true,
);

afterEach(() => {
  pushHashWithoutNavigation('#/elsewhere.md', 'permanent');
  endFollowingRename();
  window.history.replaceState(null, '', startUrl);
});

function showing(path: string) {
  window.history.replaceState(null, '', hashFromDocPath(storedDocumentPath(path)));
}

test('while a rename is being followed, the address of the file it left keeps what it shows', () => {
  showing('notes/roadmap.mdx');
  beginFollowingRename('notes/roadmap', listing);
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(true);
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.md')).toBe(false);
  expect(holdsAddressOfFollowedRename('#/notes/roadmap')).toBe(false);
});

test('the old address stays held after the follow ends, until the address moves on', () => {
  showing('notes/roadmap.mdx');
  beginFollowingRename('notes/roadmap', listing);
  endFollowingRename();
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(true);
  pushHashWithoutNavigation('#/archive/roadmap.mdx', 'permanent');
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(false);
});

test('a follow that ends away from the old address is forgotten', () => {
  showing('other.md');
  beginFollowingRename('notes/roadmap', listing);
  endFollowingRename();
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(false);
});

test('going to another page forgets the follow, so coming back is checked against the page list', () => {
  showing('notes/roadmap.mdx');
  beginFollowingRename('notes/roadmap', listing);
  pushHashWithoutNavigation('#/other.md', 'permanent');
  showing('notes/roadmap.mdx');
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(false);
});

test('the address the tab shows for the renamed page is held even once the page list has dropped it', () => {
  showing('notes/roadmap.mdx');
  beginFollowingRename('notes/roadmap', documentIndexOf(new Map(), true));
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.mdx')).toBe(true);
  expect(holdsAddressOfFollowedRename('#/notes/roadmap.md')).toBe(false);
});

test('a document the listing does not name and the tab does not show leaves no address to hold', () => {
  showing('other.md');
  beginFollowingRename('ghost', listing);
  expect(holdsAddressOfFollowedRename('#/ghost.md')).toBe(false);
  expect(holdsAddressOfFollowedRename('#/other.md')).toBe(false);
});

function routeChanged(): Promise<void> {
  return new Promise((resolve) => {
    const stop = subscribeRoute(() => {
      stop();
      resolve();
    });
  });
}

test('an address waiting for the listing is dropped once the person navigates away, even after going back', async () => {
  onTestFinished(forgetAwaitedListedAddress);
  showing('other.md');
  const writes: string[] = [];
  writeAddressOnceListed(
    'copy',
    (index) => hashFromListedDoc(index, 'copy'),
    (hash) => writes.push(hash),
  );
  expect(holdsAddressAwaitingListing('#/other.md')).toBe(true);

  const left = routeChanged();
  pushRoute('#/elsewhere.md');
  await left;
  const back = routeChanged();
  window.history.back();
  await back;
  expect(window.location.hash).toBe('#/other.md');

  expect(holdsAddressAwaitingListing('#/other.md')).toBe(false);
  onTestFinished(showSoleDocument('copy', storedDocumentPath('copy.md')));
  expect(writes).toEqual([]);
});

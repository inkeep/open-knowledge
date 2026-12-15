import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { pushRoute, subscribeRoute } from '@/lib/app-route';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hashIfListed } from '@/lib/doc-hash';
import { forgetAwaitedListedAddress } from '@/lib/followed-rename-address';
import { attachToastHost, type PresentedNotice } from '@/lib/toast';
import { pushLinkedHashOnceListed } from './internal-link-helpers';
import {
  beginPageListRefresh,
  cancelScheduledPageListRefresh,
  currentDocumentIndex,
  endPageListRefresh,
  showSoleDocument,
} from './page-list-cache';

const startUrl = window.location.href;

afterEach(() => {
  forgetAwaitedListedAddress();
  window.history.replaceState(null, '', startUrl);
});

function routeChanged(): Promise<void> {
  return new Promise((resolve) => {
    const stop = subscribeRoute(() => {
      stop();
      resolve();
    });
  });
}

function linkToCopy(): string | null {
  return hashIfListed(currentDocumentIndex(), 'copy.md');
}

test('a link to a page the listing has not named yet does not open once the person has gone elsewhere', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const refresh = beginPageListRefresh();
  onTestFinished(() => endPageListRefresh(refresh));
  const followed = pushLinkedHashOnceListed('copy.md', linkToCopy);

  const left = routeChanged();
  pushRoute('#/elsewhere.md');
  await left;
  onTestFinished(showSoleDocument('copy.md', storedDocumentPath('copy.md')));
  await followed;

  expect(window.location.hash).toBe('#/elsewhere.md');
});

test('a link followed while the page list cannot be read says so and offers Try again', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const shown: PresentedNotice[] = [];
  onTestFinished(
    attachToastHost({
      add: (notice) => {
        if (notice.data) shown.push(notice.data);
        return notice.id ?? 'notice';
      },
      close: () => {},
    }),
  );
  await Promise.resolve();
  const refresh = beginPageListRefresh();
  const followed = pushLinkedHashOnceListed('copy.md', linkToCopy);

  endPageListRefresh(refresh);
  await followed;

  expect(shown.map((notice) => [notice.title, notice.actions?.main?.label])).toEqual([
    ["Couldn't check this link.", 'Try again'],
  ]);
  expect(window.location.hash).toBe('#/other.md');
});

function collectNotices() {
  const shown: PresentedNotice[] = [];
  const closed: (string | undefined)[] = [];
  onTestFinished(
    attachToastHost({
      add: (notice) => {
        if (notice.data) shown.push(notice.data);
        return notice.id ?? 'notice';
      },
      close: (id) => {
        closed.push(id);
      },
    }),
  );
  return { shown, closed };
}

async function followWhileListingFails(...links: readonly (() => string | null)[]): Promise<void> {
  const refresh = beginPageListRefresh();
  const followed = links.map((link) => pushLinkedHashOnceListed('copy.md', link));
  endPageListRefresh(refresh);
  await Promise.all(followed);
}

test('Try again after the page list could not be read asks for the list again and opens the page once it is listed', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const { shown } = collectNotices();
  onTestFinished(cancelScheduledPageListRefresh);
  await Promise.resolve();
  await followWhileListingFails(linkToCopy);

  shown[0]?.actions?.main?.onSelect(document.body);
  await Promise.resolve();
  onTestFinished(showSoleDocument('copy.md', storedDocumentPath('copy.md')));
  await Promise.resolve();

  expect(shown.map((notice) => notice.title)).toEqual(["Couldn't check this link."]);
  expect(window.location.hash).toBe(linkToCopy());
});

test('the notice that a link could not be checked goes away when the brain changes', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const { shown, closed } = collectNotices();
  await Promise.resolve();
  await followWhileListingFails(linkToCopy);
  expect(shown).toHaveLength(1);

  switchBrainScope(getBrainScope());

  expect(closed).toContain(shown[0]?.id);
});

test('when two links into the same unlisted page wait for the list, the notice and its Try again belong to the later one', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const { shown } = collectNotices();
  onTestFinished(cancelScheduledPageListRefresh);
  await Promise.resolve();
  const linkTo = (anchor: string) => () => hashIfListed(currentDocumentIndex(), 'copy.md', anchor);
  await followWhileListingFails(linkTo('first'), linkTo('later'));
  expect(shown).toHaveLength(1);

  shown[0]?.actions?.main?.onSelect(document.body);
  await Promise.resolve();
  onTestFinished(showSoleDocument('copy.md', storedDocumentPath('copy.md')));
  await Promise.resolve();

  expect(window.location.hash).toBe(linkTo('later')());
});

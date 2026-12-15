import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import {
  beginPageListRefresh,
  endPageListRefresh,
  showSoleDocument,
} from '@/editor/page-list-cache';
import { pushRoute, subscribeRoute } from '@/lib/app-route';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { forgetAwaitedListedAddress } from '@/lib/followed-rename-address';
import { attachToastHost, type PresentedNotice, toast } from '@/lib/toast';
import { writeCreatedPageHash } from './create-page';

const startUrl = window.location.href;

afterEach(() => {
  forgetAwaitedListedAddress();
  toast.clearAll();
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

test('a created page whose stored path is not yet listed does not open once the person has left and come back', async () => {
  window.history.replaceState(null, '', '#/other.md');
  const refresh = beginPageListRefresh();
  onTestFinished(() => endPageListRefresh(refresh));
  writeCreatedPageHash('Plan', storedDocumentPath('Plan.MDX'), getBrainScopeGeneration());
  expect(window.location.hash).toBe('#/other.md');

  const left = routeChanged();
  pushRoute('#/elsewhere.md');
  await left;
  const back = routeChanged();
  window.history.back();
  await back;
  expect(window.location.hash).toBe('#/other.md');

  onTestFinished(showSoleDocument('Plan', storedDocumentPath('Plan.mdx')));

  expect(window.location.hash).toBe('#/other.md');
});

test('a created page that cannot be opened because the page list cannot be read says so', async () => {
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
  writeCreatedPageHash('Plan', storedDocumentPath('Plan.MDX'), getBrainScopeGeneration());

  endPageListRefresh(refresh);
  await Promise.resolve();
  await Promise.resolve();

  expect(shown.map((notice) => notice.title)).toEqual(["Couldn't open Plan.MDX."]);
  expect(window.location.hash).toBe('#/other.md');
});

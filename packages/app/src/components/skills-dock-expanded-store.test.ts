import { afterEach, expect, test } from 'vitest';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibilityRequest,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import {
  requestSkillsDockExpanded,
  requestSkillsDockOpen,
  subscribeSkillsDockExpanded,
} from './skills-dock-expanded-store';

afterEach(() => {
  __resetPaneVisibilityStoreForTests();
});

test('notifies subscribers so an outside reveal reaches the mounted dock', () => {
  const seen: boolean[] = [];
  const unsubscribe = subscribeSkillsDockExpanded((value) => seen.push(value));

  requestSkillsDockExpanded();
  requestSkillsDockOpen(false);
  expect(seen).toEqual([true, false]);

  unsubscribe();
  requestSkillsDockOpen(true);
  expect(seen).toEqual([true, false]);
});

test('asking for the dock also asks a hidden editor to show, since the dock lives in it', () => {
  const requests: PaneVisibilityRequest[] = [];
  paneVisibilityStore.subscribeRequests((request) => requests.push(request));

  requestSkillsDockExpanded();

  expect(requests).toEqual([{ pane: 'editor', open: true }]);
});

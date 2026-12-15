import { afterEach, expect, it } from 'vitest';
import { noteCreation, resetWatchedCreationsForTests, watchedCreations } from './creation-watch';
import type { WatchedCreation } from './creation-watch-state';

const fieldNotes: Omit<WatchedCreation, 'phase'> = {
  brainId: 'op-1',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  name: 'Field notes',
  description: '',
  alias: 'field-notes',
  audience: 'team',
};

afterEach(() => {
  resetWatchedCreationsForTests();
});

it('holds the creations noted in this tab, and keeps the same list for an event that changes nothing', () => {
  noteCreation({ kind: 'accepted', creation: fieldNotes });
  const before = watchedCreations();
  expect(before).toEqual([{ ...fieldNotes, phase: 'pending' }]);
  noteCreation({ kind: 'ended', brainId: 'other' });
  expect(watchedCreations()).toBe(before);
});

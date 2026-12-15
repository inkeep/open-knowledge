import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainOpenAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { act, render } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { ProviderPool } from '@/editor/provider-pool';
import { shownLocalBrainServer, switchBrainScope } from '@/lib/brain-scope';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';

const shownDocument = vi.hoisted(() => {
  type Shown = {
    collaborationSession: unknown;
    providerPool: unknown;
  };
  let value: Shown = { collaborationSession: null, providerPool: null };
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: Shown) {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () =>
    useSyncExternalStore(shownDocument.subscribe, shownDocument.get, shownDocument.get),
}));

import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { FollowLocalBrainServer } from './FollowLocalBrainServer';

const parsed = parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
if (parsed === undefined) throw new Error('not a brain id');
const ATLAS = parsed;
const NOTHING_LISTENS = 'http://127.0.0.1:1';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  shownDocument.set({ collaborationSession: null, providerPool: null });
  switchBrainScope({ brainPath: null });
});

test("a lost connection holds the brain's plain requests and asks the open once, and an answer at the same address releases them", async () => {
  enterListedBrain({
    brain: { host: 'device', brainId: ATLAS },
    server: NOTHING_LISTENS,
    name: 'Atlas',
    folder: null,
  });
  const answer = Promise.withResolvers<BrainOpenAnswer>();
  const reopen = vi.fn(() => answer.promise);
  render(
    <FollowLocalBrainServer
      brainId={ATLAS}
      server={NOTHING_LISTENS}
      reopening={{ reopen, moveTo: vi.fn(), fail: vi.fn() }}
    />,
  );

  const session = new CollaborationSession('ws://127.0.0.1:1/collab', new CollaborationLifecycle());
  const pool = new ProviderPool(3, { session });
  cleanups.push(() => {
    pool.dispose();
    session.dispose();
  });
  act(() => shownDocument.set({ collaborationSession: session, providerPool: pool }));
  expect(shownLocalBrainServer({ host: 'device', brainId: ATLAS })).toBe(NOTHING_LISTENS);
  pool.open('followed');
  pool.setActive('followed');

  await vi.waitFor(() => expect(reopen).toHaveBeenCalledTimes(1), { timeout: 5_000 });
  expect(shownLocalBrainServer({ host: 'device', brainId: ATLAS })).toBeNull();

  await act(async () => {
    answer.resolve({ kind: 'ready', origin: NOTHING_LISTENS });
    await answer.promise;
  });
  await vi.waitFor(() =>
    expect(shownLocalBrainServer({ host: 'device', brainId: ATLAS })).toBe(NOTHING_LISTENS),
  );
});

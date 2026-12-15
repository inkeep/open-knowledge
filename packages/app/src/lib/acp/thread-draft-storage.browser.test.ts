import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { JSONContent } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import {
  KEPT_THREAD_DRAFTS,
  loadStoredThreadDraft,
  saveStoredThreadDraft,
  THREAD_DRAFT_MAX_AGE_MS,
  threadDraftPlace,
} from './thread-draft-storage';

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

function showBrain(): void {
  const brainId = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:4310',
    name: 'Atlas',
    folder: null,
  });
  onTestFinished(() => {
    for (const key of Object.keys(localStorage))
      if (key.includes(brainId)) localStorage.removeItem(key);
  });
}

function draft(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function save(threadId: string, text: string, now: number): void {
  const place = threadDraftPlace(threadId) ?? expect.unreachable('a brain is shown');
  saveStoredThreadDraft(place, draft(text), { now });
}

test('a brain keeps only its most recently saved chat drafts', () => {
  showBrain();
  for (let index = 0; index <= KEPT_THREAD_DRAFTS; index += 1)
    save(`chat-${index}`, `draft ${index}`, 1_000 + index);

  expect(loadStoredThreadDraft('chat-0', 2_000)).toBeNull();
  expect(loadStoredThreadDraft('chat-1', 2_000)).toEqual(draft('draft 1'));
  expect(loadStoredThreadDraft(`chat-${KEPT_THREAD_DRAFTS}`, 2_000)).toEqual(
    draft(`draft ${KEPT_THREAD_DRAFTS}`),
  );
});

test('a chat draft is restored within the keep period and not after it', () => {
  showBrain();
  save('chat-recent', 'still wanted', 0);

  expect(loadStoredThreadDraft('chat-recent', THREAD_DRAFT_MAX_AGE_MS - 1)).toEqual(
    draft('still wanted'),
  );
  expect(loadStoredThreadDraft('chat-recent', THREAD_DRAFT_MAX_AGE_MS)).toBeNull();
});

test('saving a new draft removes drafts abandoned past the keep period', () => {
  showBrain();
  save('chat-abandoned', 'never sent', 0);

  save('chat-new', 'fresh', THREAD_DRAFT_MAX_AGE_MS);

  expect(loadStoredThreadDraft('chat-abandoned', 1)).toBeNull();
  expect(loadStoredThreadDraft('chat-new', THREAD_DRAFT_MAX_AGE_MS)).toEqual(draft('fresh'));
});

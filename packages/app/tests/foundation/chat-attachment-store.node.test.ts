import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type {
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { openChatAttachmentStore } from './chat-attachment-store.test-helper';

function nextMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('closing removes the store only after a discard it accepted settles, and refuses a discard that arrives once it has begun', async () => {
  const received: ChatAttachmentRequest[] = [];
  let release: (result: ChatAttachmentResult) => void = () => undefined;
  let held = false;
  let heldWhenRemovalStarted: boolean | undefined;
  const store = await openChatAttachmentStore({
    createDispatch: async () => (request) => {
      received.push(request);
      held = true;
      return new Promise((resolve) => {
        release = (result) => {
          held = false;
          resolve(result);
        };
      });
    },
    removeHome: async (home) => {
      heldWhenRemovalStarted = held;
      await rm(home, { recursive: true, force: true });
    },
  });
  const { home } = store.opened;

  const accepted = store.dispatch({ kind: 'discard', draftId: 'accepted-draft' });
  const closed = store.close();
  const lateRefused = expect(
    store.dispatch({ kind: 'discard', draftId: 'late-draft' }),
  ).rejects.toThrow('The chat attachment store is closing');
  await nextMacrotask();
  release({ ok: true, kind: 'discard' });

  await expect(accepted).resolves.toEqual({ ok: true, kind: 'discard' });
  await lateRefused;
  await closed;
  expect(heldWhenRemovalStarted).toBe(false);
  expect(received).toEqual([{ kind: 'discard', draftId: 'accepted-draft' }]);
  expect(existsSync(home)).toBe(false);
});

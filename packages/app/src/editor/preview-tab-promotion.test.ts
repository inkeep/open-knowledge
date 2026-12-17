import { getSchema } from '@tiptap/core';
import { EditorState as PMEditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { markAutonomousFragmentEdit } from './extensions/autonomous-fragment-edit';
import { sharedExtensions } from './extensions/shared';
import {
  isUserIntentPmTransaction,
  requestPreviewTabPromotion,
  subscribePreviewTabPromotion,
} from './preview-tab-promotion';

let unsubscribePromotion: (() => void) | undefined;

function pmTransaction(docChanged: boolean, syncMeta?: unknown) {
  return {
    docChanged,
    getMeta: (key: unknown) => (key === ySyncPluginKey ? syncMeta : undefined),
  } as unknown as Parameters<typeof isUserIntentPmTransaction>[0];
}

afterEach(() => {
  unsubscribePromotion?.();
});

describe('isUserIntentPmTransaction', () => {
  test('a local content change with no sync meta is a user edit', () => {
    expect(isUserIntentPmTransaction(pmTransaction(true))).toBe(true);
  });

  test('a CRDT-origin change is not — this is what keeps agent writes from promoting', () => {
    expect(isUserIntentPmTransaction(pmTransaction(true, { isChangeOrigin: true }))).toBe(false);
  });

  test('selection-only transactions are not edits', () => {
    expect(isUserIntentPmTransaction(pmTransaction(false))).toBe(false);
  });

  test('a NodeView representation swap is not a user edit', () => {
    const schema = getSchema(sharedExtensions);
    const state = PMEditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph', null, [schema.text('body')])]),
    });
    const swap = markAutonomousFragmentEdit(state.tr.insertText('x', 1));

    expect(swap.docChanged).toBe(true);
    expect(isUserIntentPmTransaction(swap)).toBe(false);
    expect(isUserIntentPmTransaction(state.tr.insertText('x', 1))).toBe(true);
  });

  test('any present sync meta counts as sync, whatever its shape', () => {
    expect(isUserIntentPmTransaction(pmTransaction(true, {}))).toBe(false);
    expect(isUserIntentPmTransaction(pmTransaction(true, { isChangeOrigin: false }))).toBe(false);
  });
});

describe('the user-edit listener', () => {
  test('notifications reach the registered listener', () => {
    const listener = vi.fn();
    unsubscribePromotion = subscribePreviewTabPromotion(listener);
    requestPreviewTabPromotion('docs/notes');
    expect(listener).toHaveBeenCalledWith('docs/notes');
  });

  test('unregistering stops delivery', () => {
    const listener = vi.fn();
    unsubscribePromotion = subscribePreviewTabPromotion(listener);
    unsubscribePromotion?.();
    requestPreviewTabPromotion('docs/notes');
    expect(listener).not.toHaveBeenCalled();
  });

  test('an empty documentPath is dropped rather than forwarded', () => {
    const listener = vi.fn();
    unsubscribePromotion = subscribePreviewTabPromotion(listener);
    requestPreviewTabPromotion('');
    expect(listener).not.toHaveBeenCalled();
  });

  test('notifying with no listener registered is a no-op', () => {
    expect(() => requestPreviewTabPromotion('docs/notes')).not.toThrow();
  });
});

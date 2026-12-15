import { sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { expect, test } from 'vitest';
import { getDescriptor } from '../registry/index.ts';
import { consumeAutoOpen, createChildNode, focusInsertedComponent } from './component-items';

test('closing the editor before the next frame discards the pending component selection', async () => {
  const editor = new Editor({
    extensions: sharedExtensions,
    content: { type: 'doc', content: [createChildNode('img')] },
  });
  focusInsertedComponent(editor, 0, getDescriptor('img'));
  editor.destroy();
  await new Promise(requestAnimationFrame);
  expect(consumeAutoOpen(0)).toBe(false);
});

import { expect, test } from 'vitest';
import { commentComposerReferenceRect } from './selection-composer-position';

test('places the composer below a formatting toolbar that flipped beneath the selection', () => {
  const selection = new DOMRect(160, 60, 400, 40);
  const toolbar = new DOMRect(55, 108, 900, 75);

  const anchor = commentComposerReferenceRect(selection, toolbar);
  expect([anchor.left, anchor.top, anchor.right, anchor.bottom]).toEqual([160, 60, 560, 183]);
});

test('keeps the normal selection anchor when the toolbar is above or elsewhere', () => {
  const selection = new DOMRect(160, 250, 400, 40);

  expect(commentComposerReferenceRect(selection, new DOMRect(55, 160, 900, 75))).toBe(selection);
  expect(commentComposerReferenceRect(selection, new DOMRect(700, 298, 100, 75))).toBe(selection);
});

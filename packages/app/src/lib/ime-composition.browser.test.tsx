import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { isImeCompositionKey } from './ime-composition.ts';

function keyResult(init: KeyboardEventInit & { keyCode?: number }): boolean | undefined {
  let result: boolean | undefined;
  render(
    <input
      onKeyDown={(event) => {
        result = isImeCompositionKey(event);
      }}
    />,
  );
  fireEvent.keyDown(screen.getByRole('textbox'), init);
  return result;
}

describe('isImeCompositionKey', () => {
  test('is true while a composition is active', () => {
    expect(keyResult({ key: 'Enter', isComposing: true })).toBe(true);
  });

  test("is true for Safari's confirming Enter (keyCode 229, isComposing false)", () => {
    expect(keyResult({ key: 'Enter', keyCode: 229, isComposing: false })).toBe(true);
  });

  test('is false for an ordinary Enter', () => {
    expect(keyResult({ key: 'Enter', keyCode: 13 })).toBe(false);
  });
});

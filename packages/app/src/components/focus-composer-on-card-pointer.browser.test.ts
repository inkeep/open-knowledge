import { describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { focusComposerInputOnCardPointer } from './focus-composer-on-card-pointer';

function harness() {
  const root = document.createElement('div');
  const card = document.createElement('div');
  const padding = document.createElement('div');
  padding.textContent = 'Composer padding';
  const control = document.createElement('button');
  control.textContent = 'Composer control';
  const field = document.createElement('textarea');
  field.value = 'Draft message';
  field.setSelectionRange(0, 0);
  card.append(padding, control, field);
  const portaledRow = document.createElement('div');
  portaledRow.setAttribute('role', 'menuitemradio');
  portaledRow.tabIndex = 0;
  portaledRow.textContent = 'Portaled choice';
  root.append(card, portaledRow);
  document.body.append(root);
  onTestFinished(() => root.remove());

  let pressed: MouseEvent | undefined;
  const calls = { focus: 0, focusEnd: 0 };
  const inputRef: { current: { focus: () => void; focusEnd?: () => void } } = {
    current: {
      focus: () => {
        calls.focus += 1;
        field.focus();
      },
    },
  };
  root.addEventListener('mousedown', (event) => {
    pressed = event;
    focusComposerInputOnCardPointer(
      { target: event.target, currentTarget: card, preventDefault: () => event.preventDefault() },
      inputRef,
    );
  });

  return {
    control,
    field,
    portaledRow,
    pressPadding: () => page.getByText('Composer padding', { exact: true }).click(),
    withFocusEnd: () => {
      inputRef.current.focusEnd = () => {
        calls.focusEnd += 1;
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      };
    },
    defaultPrevented: () => pressed?.defaultPrevented,
    handleCalls: () => ({ ...calls }),
  };
}

describe('the composer card pointer affordance', () => {
  test('a press on the card whitespace focuses the field', async () => {
    const { field, pressPadding, defaultPrevented, handleCalls } = harness();

    await pressPadding();

    expect(document.activeElement).toBe(field);
    expect(defaultPrevented()).toBe(true);
    expect(handleCalls()).toEqual({ focus: 1, focusEnd: 0 });
  });

  test('a handle offering focusEnd puts the caret at the end', async () => {
    const { field, pressPadding, withFocusEnd, defaultPrevented, handleCalls } = harness();
    withFocusEnd();

    await pressPadding();

    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([
      field.value.length,
      field.value.length,
    ]);
    expect(defaultPrevented()).toBe(true);
    expect(handleCalls()).toEqual({ focus: 0, focusEnd: 1 });
  });

  test("a press on a control the card owns is the control's", async () => {
    const { control, withFocusEnd, defaultPrevented, handleCalls } = harness();
    withFocusEnd();

    await page.getByRole('button', { name: 'Composer control' }).click();

    expect(document.activeElement).toBe(control);
    expect(defaultPrevented()).toBe(false);
    expect(handleCalls()).toEqual({ focus: 0, focusEnd: 0 });
  });

  test('a press inside a portaled floater is left alone', async () => {
    const { portaledRow, withFocusEnd, defaultPrevented, handleCalls } = harness();
    withFocusEnd();

    await page.getByRole('menuitemradio', { name: 'Portaled choice' }).click();

    expect(document.activeElement).toBe(portaledRow);
    expect(defaultPrevented()).toBe(false);
    expect(handleCalls()).toEqual({ focus: 0, focusEnd: 0 });
  });
});

import type { Popover as BasePopover } from '@base-ui/react/popover';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ignoreToastInteractOutside, keepOpenOnToastPress } from './toast-outside-guard';

type Details = BasePopover.Root.ChangeEventDetails;

afterEach(() => {
  document.body.innerHTML = '';
});

function toastButton(): HTMLButtonElement {
  const viewport = document.createElement('section');
  viewport.dataset.slot = 'toast-viewport';
  const card = document.createElement('div');
  card.dataset.slot = 'notice-card';
  const button = document.createElement('button');
  card.append(button);
  viewport.append(card);
  document.body.append(viewport);
  return button;
}

function pageButton(): HTMLButtonElement {
  const button = document.createElement('button');
  document.body.append(button);
  return button;
}

function change(reason: Details['reason'], event: Event) {
  const cancel = vi.fn();
  return { details: { reason, event, cancel } as unknown as Details, cancel };
}

function pressOn(target: Element): Event {
  const event = new PointerEvent('pointerdown', { bubbles: true });
  target.dispatchEvent(event);
  return event;
}

describe('keepOpenOnToastPress', () => {
  test.each([
    ['an outside press', 'outside-press', () => pressOn(toastButton())],
    [
      'focus moving',
      'focus-out',
      () => new FocusEvent('focusout', { relatedTarget: toastButton() }),
    ],
  ] as const)('keeps the popover open when %s lands in the toaster', (_case, reason, event) => {
    const onOpenChange = vi.fn();
    const { details, cancel } = change(reason, event());
    keepOpenOnToastPress(onOpenChange)(false, details);
    expect(cancel).toHaveBeenCalledOnce();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  test.each([
    ['an outside press', 'outside-press', () => pressOn(pageButton())],
    [
      'focus moving',
      'focus-out',
      () => new FocusEvent('focusout', { relatedTarget: pageButton() }),
    ],
  ] as const)('lets the popover close when %s lands elsewhere', (_case, reason, event) => {
    const onOpenChange = vi.fn();
    const { details, cancel } = change(reason, event());
    keepOpenOnToastPress(onOpenChange)(false, details);
    expect(cancel).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false, details);
  });

  test('passes an opening through even from the toaster', () => {
    const onOpenChange = vi.fn();
    const { details, cancel } = change('trigger-press', pressOn(toastButton()));
    keepOpenOnToastPress(onOpenChange)(true, details);
    expect(cancel).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true, details);
  });

  test('guards a popover that has no handler of its own', () => {
    const { details, cancel } = change('outside-press', pressOn(toastButton()));
    expect(() => keepOpenOnToastPress()(false, details)).not.toThrow();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('ignoreToastInteractOutside', () => {
  test.each([
    ['with a consumer', vi.fn()],
    ['without a consumer', undefined],
  ] as const)(
    'a toast interaction prevents dismissal and an outside interaction passes through %s',
    (_name, consumer) => {
      const guard = ignoreToastInteractOutside(consumer);
      function interact(target: HTMLElement) {
        const event = new CustomEvent('dismissableLayer.pointerDownOutside', {
          cancelable: true,
          detail: { originalEvent: new PointerEvent('pointerdown') },
        });
        target.dispatchEvent(event);
        guard(event);
        return event;
      }
      expect(interact(toastButton()).defaultPrevented).toBe(true);
      if (consumer) expect(consumer).not.toHaveBeenCalled();
      const outside = interact(pageButton());
      expect(outside.defaultPrevented).toBe(false);
      if (consumer) expect(consumer).toHaveBeenCalledExactlyOnceWith(outside);
    },
  );
});

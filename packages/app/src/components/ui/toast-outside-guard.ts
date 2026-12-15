import type { Popover as BasePopover } from '@base-ui/react/popover';
import type { Dialog as DialogPrimitive } from 'radix-ui';
import type * as React from 'react';

type InteractOutsideHandler = NonNullable<
  React.ComponentProps<typeof DialogPrimitive.Content>['onInteractOutside']
>;

function isToastTarget(target: EventTarget | null) {
  return (
    target instanceof Element &&
    target.closest(
      '[data-slot="toast-viewport"] :is([data-slot="notice-card"], [data-slot="toast-disclosure"])',
    ) !== null
  );
}

export function ignoreToastInteractOutside(
  onInteractOutside?: InteractOutsideHandler,
): InteractOutsideHandler {
  return (event) => {
    if (isToastTarget(event.target)) {
      event.preventDefault();
      return;
    }
    onInteractOutside?.(event);
  };
}

type PopoverOpenChange = NonNullable<BasePopover.Root.Props['onOpenChange']>;

const LEAVING_REASONS: ReadonlySet<string> = new Set([
  'outside-press',
  'focus-out',
] as const satisfies readonly BasePopover.Root.ChangeEventReason[]);

function enteredToaster(event: Event): boolean {
  const reached = event instanceof FocusEvent ? event.relatedTarget : event.target;
  return isToastTarget(reached);
}

export function keepOpenOnToastPress(onOpenChange?: PopoverOpenChange): PopoverOpenChange {
  return (open, details) => {
    if (!open && LEAVING_REASONS.has(details.reason) && enteredToaster(details.event)) {
      details.cancel();
      return;
    }
    onOpenChange?.(open, details);
  };
}

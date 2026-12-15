'use client';

import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import type * as React from 'react';
import { useEffect } from 'react';

import { useParkedOverlayContainer } from '@/lib/activity-park';
import { cn } from '@/lib/utils';
import { escapeHandledAbove, watchEscapesHandledAbove } from './escape-handled-above';
import { keepOpenOnToastPress } from './toast-outside-guard';

type PopoverStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Popover({ onOpenChange, ...props }: PopoverPrimitive.Root.Props) {
  return (
    <PopoverPrimitive.Root
      data-slot="popover"
      onOpenChange={keepOpenOnToastPress((open, details) => {
        if (!open && details.reason === 'escape-key' && escapeHandledAbove(details.event)) {
          details.cancel();
          details.allowPropagation();
          return;
        }
        onOpenChange?.(open, details);
      })}
      {...props}
    />
  );
}

function PopoverTrigger({ ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props} />;
}

function PopoverContent({
  className,
  positionerClassName,
  anchor,
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  ...props
}: PopoverStyleProps<PopoverPrimitive.Popup.Props> &
  Pick<
    PopoverPrimitive.Positioner.Props,
    'anchor' | 'align' | 'alignOffset' | 'side' | 'sideOffset'
  > & {
    positionerClassName?: string;
  }) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  useEffect(() => watchEscapesHandledAbove(document), []);
  return (
    <PopoverPrimitive.Portal container={parkedOverlayContainer}>
      <PopoverPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className={cn('isolate z-50', positionerClassName)}
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            'z-50 flex w-72 max-w-(--available-width) origin-(--transform-origin) flex-col gap-2.5 rounded-lg bg-popover p-2.5 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
            'motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
            className,
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="popover-header"
      className={cn('flex flex-col gap-0.5 text-sm', className)}
      {...props}
    />
  );
}

const POPOVER_TITLE_CLASS = 'font-medium';
const POPOVER_DESCRIPTION_CLASS = 'text-muted-foreground';

function PopoverTitle({ className, ...props }: PopoverStyleProps<PopoverPrimitive.Title.Props>) {
  return (
    <PopoverPrimitive.Title
      data-slot="popover-title"
      className={cn(POPOVER_TITLE_CLASS, className)}
      {...props}
    />
  );
}

function PopoverSectionTitle({ className, ...props }: React.ComponentProps<'h2'>) {
  return <h2 data-slot="popover-title" className={cn(POPOVER_TITLE_CLASS, className)} {...props} />;
}

function PopoverDescription({
  className,
  ...props
}: PopoverStyleProps<PopoverPrimitive.Description.Props>) {
  return (
    <PopoverPrimitive.Description
      data-slot="popover-description"
      className={cn(POPOVER_DESCRIPTION_CLASS, className)}
      {...props}
    />
  );
}

function PopoverSectionDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="popover-description"
      className={cn(POPOVER_DESCRIPTION_CLASS, className)}
      {...props}
    />
  );
}

export {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverSectionDescription,
  PopoverSectionTitle,
  PopoverTitle,
  PopoverTrigger,
};

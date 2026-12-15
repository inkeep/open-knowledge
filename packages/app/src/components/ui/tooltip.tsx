'use client';

import { Tooltip as TooltipPrimitive } from 'radix-ui';
import * as React from 'react';

import { useParkedOverlayContainer } from '@/lib/activity-park';
import { cn } from '@/lib/utils';
import { SURFACE_ARROW_CLASSES, SURFACE_EDGE_CLASSES } from './surface-edge';

function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  );
}

type InputModality = 'keyboard' | 'pointer' | 'touch';

let inputModality: InputModality = 'pointer';
let inputModalityTracked = false;

function trackInputModality() {
  if (inputModalityTracked) return;
  inputModalityTracked = true;
  document.addEventListener(
    'pointerdown',
    (event) => {
      inputModality = event.pointerType === 'touch' ? 'touch' : 'pointer';
    },
    true,
  );
  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType === 'touch') return;
      if (event.movementX !== 0 || event.movementY !== 0) inputModality = 'pointer';
    },
    true,
  );
  document.addEventListener(
    'keydown',
    () => {
      inputModality = 'keyboard';
    },
    true,
  );
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
}

function TooltipTrigger({
  asChild,
  type,
  onFocus,
  onPointerMove,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  React.useEffect(trackInputModality, []);

  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      asChild={asChild}
      type={asChild ? type : (type ?? 'button')}
      onFocus={(event) => {
        onFocus?.(event);
        if (inputModality === 'touch') event.preventDefault();
      }}
      onPointerMove={(event) => {
        onPointerMove?.(event);
        if (inputModality === 'touch') event.preventDefault();
      }}
      {...props}
    />
  );
}

function TooltipContent({
  className,
  sideOffset = 0,
  collisionPadding = 8,
  arrow = true,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & { arrow?: boolean }) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  return (
    <TooltipPrimitive.Portal container={parkedOverlayContainer}>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cn(
          'z-50 inline-flex w-fit max-w-[min(var(--container-xs),var(--radix-tooltip-content-available-width))] origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:data-[state=delayed-open]:animate-none motion-reduce:duration-0',
          SURFACE_EDGE_CLASSES,
          className,
        )}
        {...props}
      >
        {children}
        {arrow ? (
          <TooltipPrimitive.Arrow
            className={cn(
              'z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground',
              SURFACE_ARROW_CLASSES,
            )}
          />
        ) : null}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };

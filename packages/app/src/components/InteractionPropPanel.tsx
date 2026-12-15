/**
 * We can't use `<PopoverTrigger>` directly because chips render as plain DOM (precedent #activity-suspense-use-promise — 768
 * React portals collapses to one singleton).
 */

import { autoUpdate, type VirtualElement } from '@floating-ui/dom';
import { type FC, type ReactNode, useLayoutEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent } from './ui/base-popover';

type InteractionPropPanelKind =
  | 'internal-link'
  | 'wiki-link'
  | 'raw-mdx-fallback'
  | 'jsx-component';

function reachedRelatedControl(
  event: Event,
  belongsToPanel?: (element: Element) => boolean,
): boolean {
  const reached = event instanceof FocusEvent ? event.relatedTarget : event.target;
  return (
    reached instanceof Element &&
    (reached.closest('[data-ok-layer-spawned]') !== null || belongsToPanel?.(reached) === true)
  );
}

interface InteractionPropPanelProps {
  kind: InteractionPropPanelKind;
  ariaLabel: string;
  ariaDescribedBy?: string;
  onDeactivate: () => void;
  belongsToPanel?: (element: Element) => boolean;
  children: ReactNode;
  triggerReference: VirtualElement;
  layout?: 'standard' | 'wide';
  className?: string;
  'data-slot'?: string;
}

export const InteractionPropPanel: FC<InteractionPropPanelProps> = ({
  kind,
  ariaLabel,
  ariaDescribedBy,
  onDeactivate,
  belongsToPanel,
  children,
  triggerReference,
  layout = 'standard',
  className,
  'data-slot': dataSlot,
}) => {
  const anchorRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const stop = autoUpdate(triggerReference, anchor, () => {
      const rect = triggerReference.getBoundingClientRect();
      if (!anchor.isConnected) return;
      anchor.style.left = `${rect.left}px`;
      anchor.style.top = `${rect.top}px`;
      anchor.style.width = `${rect.width}px`;
      anchor.style.height = `${rect.height}px`;
    });
    return stop;
  }, [triggerReference]);

  return (
    <Popover
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (
          (details.reason === 'outside-press' || details.reason === 'focus-out') &&
          reachedRelatedControl(details.event, belongsToPanel)
        ) {
          details.cancel();
          return;
        }
        onDeactivate();
      }}
    >
      <span
        ref={anchorRef}
        aria-hidden="true"
        style={{
          position: 'fixed',
          pointerEvents: 'none',
          left: '-9999px',
          top: '-9999px',
          width: 0,
          height: 0,
        }}
      />
      <PopoverContent
        anchor={anchorRef}
        side="bottom"
        align="start"
        sideOffset={8}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        data-ok-prop-panel={kind}
        data-ok-declines-keyboard=""
        data-slot={dataSlot}
        initialFocus={false}
        finalFocus={false}
        className={cn(
          'ok-interaction-prop-panel pointer-events-auto block p-3',
          layout === 'wide' ? 'w-[min(720px,calc(100%-1rem))]' : 'w-80',
          className,
        )}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
};

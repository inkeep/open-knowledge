'use client';

import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import {
  createContext,
  type Ref,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { useParkedOverlayContainer } from '@/lib/activity-park';
import { lastInputWasTouch, trackInputModality } from '@/lib/input-modality';
import { cn } from '@/lib/utils';
import { SURFACE_ARROW_CLASSES, SURFACE_EDGE_CLASSES } from './surface-edge';

type TooltipStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

const ProviderDisablesHoverablePopup = createContext(false);

const TooltipPopupReference = createContext<{
  popupId: string;
  describesTrigger: boolean;
  setTrigger: (trigger: HTMLElement | null) => void;
  setPopup: (popup: HTMLElement | null) => void;
} | null>(null);

function collapseWhitespace(text: string | null): string {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function textAlternative(element: HTMLElement): string {
  const labelledBy = (element.getAttribute('aria-labelledby') ?? '')
    .split(/\s+/)
    .map((id) => element.ownerDocument.getElementById(id)?.textContent ?? '')
    .join(' ');
  return (
    collapseWhitespace(labelledBy) ||
    collapseWhitespace(element.getAttribute('aria-label')) ||
    collapseWhitespace(element.textContent)
  );
}

function assignRef<T>(ref: Ref<T> | undefined, element: T | null): () => void {
  if (typeof ref === 'function') {
    const cleanup = ref(element);
    return typeof cleanup === 'function' ? cleanup : () => ref(null);
  }
  if (ref) ref.current = element;
  return () => {
    if (ref) ref.current = null;
  };
}

function TooltipProvider({
  delay = 0,
  disableHoverablePopup = false,
  ...props
}: TooltipPrimitive.Provider.Props & { disableHoverablePopup?: boolean }) {
  return (
    <ProviderDisablesHoverablePopup value={disableHoverablePopup}>
      <TooltipPrimitive.Provider data-slot="tooltip-provider" delay={delay} {...props} />
    </ProviderDisablesHoverablePopup>
  );
}

function Tooltip({
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  disableHoverablePopup,
  ...props
}: TooltipPrimitive.Root.Props) {
  useEffect(trackInputModality, []);
  const popupId = useId();
  const providerDisablesHoverablePopup = use(ProviderDisablesHoverablePopup);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const open = openProp ?? uncontrolledOpen;
  const trigger = useRef<HTMLElement>(null);
  const [popup, setPopup] = useState<HTMLElement | null>(null);
  const [popupRepeatsName, setPopupRepeatsName] = useState(true);
  useLayoutEffect(() => {
    setPopupRepeatsName(
      popup === null ||
        trigger.current === null ||
        textAlternative(popup) === textAlternative(trigger.current),
    );
  });
  return (
    <TooltipPopupReference
      value={{
        popupId,
        describesTrigger: open && !popupRepeatsName,
        setTrigger: (element) => {
          trigger.current = element;
        },
        setPopup,
      }}
    >
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={open}
        onOpenChange={(nextOpen, eventDetails) => {
          if (nextOpen && eventDetails.reason === 'trigger-focus' && lastInputWasTouch()) {
            eventDetails.cancel();
            return;
          }
          onOpenChange?.(nextOpen, eventDetails);
          if (!eventDetails.isCanceled) setUncontrolledOpen(nextOpen);
        }}
        disableHoverablePopup={disableHoverablePopup ?? providerDisablesHoverablePopup}
        {...props}
      />
    </TooltipPopupReference>
  );
}

function TooltipTrigger({
  ref,
  'aria-describedby': describedBy,
  ...props
}: TooltipPrimitive.Trigger.Props) {
  const popupReference = use(TooltipPopupReference);
  const setTrigger = popupReference?.setTrigger;
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      ref={(element: HTMLButtonElement | null) => {
        const releaseCallerRef = assignRef(ref, element);
        setTrigger?.(element);
        return () => {
          releaseCallerRef();
          setTrigger?.(null);
        };
      }}
      aria-describedby={
        describedBy ?? (popupReference?.describesTrigger ? popupReference.popupId : undefined)
      }
      {...props}
    />
  );
}

function TooltipContent({
  className,
  anchor,
  side = 'top',
  sideOffset = 4,
  align = 'center',
  alignOffset = 0,
  arrow = true,
  children,
  ...props
}: TooltipStyleProps<Omit<TooltipPrimitive.Popup.Props, 'id' | 'ref'>> &
  Pick<
    TooltipPrimitive.Positioner.Props,
    'anchor' | 'align' | 'alignOffset' | 'side' | 'sideOffset'
  > & {
    arrow?: boolean;
  }) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  const popupReference = use(TooltipPopupReference);
  return (
    <TooltipPrimitive.Portal container={parkedOverlayContainer}>
      <TooltipPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        positionMethod="fixed"
        className="isolate z-70"
      >
        <TooltipPrimitive.Popup
          data-slot="tooltip-content"
          id={popupReference?.popupId}
          ref={popupReference?.setPopup}
          role="tooltip"
          className={cn(
            'z-50 inline-flex w-fit max-w-xs origin-(--transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pe-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95',
            'motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
            SURFACE_EDGE_CLASSES,
            className,
          )}
          {...props}
        >
          {children}
          {arrow ? (
            <TooltipPrimitive.Arrow
              className={cn(
                'z-50 size-2.5 translate-y-[calc(-50%-2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=inline-end]:top-1/2! data-[side=inline-end]:-start-1 data-[side=inline-end]:-translate-y-1/2 data-[side=inline-start]:top-1/2! data-[side=inline-start]:-end-1 data-[side=inline-start]:-translate-y-1/2 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5',
                SURFACE_ARROW_CLASSES,
              )}
            />
          ) : null}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger };

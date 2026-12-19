import { CircleAlert, Info, TriangleAlert } from 'lucide-react';
import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Tooltip, TooltipContent } from '@/components/ui/base-tooltip';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { cn } from '@/lib/utils';

export interface RenameHint {
  input: HTMLInputElement;
  tone: 'error' | 'warning' | 'info';
  description: string;
  message: string;
  reveal: boolean;
}

const icons = { error: CircleAlert, warning: TriangleAlert, info: Info };
const colors = {
  error: 'text-[color-mix(in_oklab,var(--destructive)_75%,var(--popover-foreground))]',
  warning: 'text-[color-mix(in_oklab,var(--warning)_75%,var(--popover-foreground))]',
  info: 'text-muted-foreground',
};

function liftedOff({ pointerType, relatedTarget }: PointerEvent) {
  return pointerType === 'touch' || (pointerType === 'pen' && relatedTarget === null);
}

function inTooltip(target: EventTarget | null) {
  return target instanceof Element && target.closest('[data-rename-tooltip]') !== null;
}

export function FileTreeRenameHint({ hint }: { hint: RenameHint }) {
  const { input, tone, message } = hint;
  const [open, setOpen] = useState(false);
  const Icon = icons[tone];

  useLayoutEffect(() => {
    if (hint.reveal) setOpen(true);
  }, [hint]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const show = () => setOpen(true);
    const hide = () => setOpen(false);
    input.addEventListener(
      'keydown',
      (event) => {
        if (!open || event.key !== 'Escape' || isNativeImeCompositionKey(event)) return;
        event.preventDefault();
        event.stopPropagation();
        hide();
      },
      { signal, capture: true },
    );
    input.addEventListener('pointerenter', show, { signal });
    input.addEventListener('pointermove', show, { signal });
    input.addEventListener('pointerdown', show, { signal });
    input.addEventListener(
      'pointerleave',
      (event) => {
        if (!liftedOff(event) && !inTooltip(event.relatedTarget)) hide();
      },
      { signal },
    );
    input.ownerDocument.addEventListener(
      'pointerdown',
      (event) => {
        if (!event.composedPath().includes(input) && !inTooltip(event.target)) hide();
      },
      { signal, capture: true },
    );
    input.getRootNode().addEventListener('scroll', hide, { signal, capture: true });
    return () => controller.abort();
  }, [input, open]);

  if (!input.parentElement) return null;
  return (
    <>
      {createPortal(
        <Icon aria-hidden="true" size={14} data-rename-feedback={tone} />,
        input.parentElement,
      )}
      <Tooltip
        disableHoverablePopup={false}
        open={open}
        onOpenChange={(nextOpen, details) => {
          if (details.reason === 'outside-press') details.cancel();
          else setOpen(nextOpen);
        }}
      >
        <TooltipContent
          data-rename-tooltip=""
          onMouseDown={(event) => event.preventDefault()}
          onPointerLeave={(event) => {
            if (!liftedOff(event.nativeEvent) && !input.matches(':hover')) setOpen(false);
          }}
          anchor={input}
          side="bottom"
          align="start"
          sideOffset={6}
          arrow={false}
          className={cn(
            'border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-lg',
            'before:absolute before:inset-x-0 before:min-w-(--anchor-width) data-[side=bottom]:before:bottom-full data-[side=bottom]:before:h-2 data-[side=top]:before:top-full data-[side=top]:before:h-2',
            'after:absolute after:inset-y-0 after:min-h-(--anchor-height) data-[side=left]:after:w-2 data-[side=right]:after:w-2',
            'ltr:data-[side=left]:after:start-full rtl:data-[side=left]:after:end-full ltr:data-[side=right]:after:end-full rtl:data-[side=right]:after:start-full',
          )}
        >
          <Icon aria-hidden="true" className={colors[tone]} size={14} />
          <span className="wrap-anywhere">{message}</span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

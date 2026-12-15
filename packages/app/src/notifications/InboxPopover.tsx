import type { ReactElement, ReactNode } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';

export function InboxPopover({
  open,
  onOpenChange,
  trigger,
  label,
  children,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly trigger: ReactElement;
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={trigger} />
      <PopoverContent
        align="end"
        aria-label={label}
        data-testid="inbox-popover"
        className="flex h-[min(36rem,var(--available-height))] w-110 max-w-[calc(100vw-1rem)] flex-col gap-0 p-0"
      >
        {open ? children : null}
      </PopoverContent>
    </Popover>
  );
}

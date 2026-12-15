import { ChevronRight } from 'lucide-react';
import { type ReactNode, type Ref, useState } from 'react';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { cn } from '@/lib/utils';

export function PropertyDisclosure({
  title,
  count,
  className,
  contentClassName,
  testId,
  open: openProp,
  onOpenChange,
  children,
  ref,
}: {
  title: ReactNode;
  count?: number;
  className?: string;
  contentClassName?: string;
  testId?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
  ref?: Ref<HTMLDivElement>;
}) {
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const open = openProp ?? !internalCollapsed;
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setInternalCollapsed(!next);
  };
  return (
    <div
      ref={ref}
      className={cn('property-panel editor-content-aligned text-sm', className)}
      data-testid={testId}
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className={cn('flex w-fit items-center gap-1.5', open && 'mb-1.5')}>
          <CollapsibleTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                className="flex h-auto w-fit items-center gap-1 bg-transparent! tracking-wider px-1 py-0.5 text-sm uppercase font-mono font-medium text-muted-foreground hover:bg-transparent hover:text-foreground space-x-1.5 data-panel-open:text-foreground"
              />
            }
          >
            <ChevronRight
              data-expanded={open}
              className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 ease-out data-[expanded=true]:rotate-90"
            />
            <span>{title}</span>
            {typeof count === 'number' && count > 0 ? (
              <Badge variant="gray" className="tabular-nums normal-case">
                {count}
              </Badge>
            ) : null}
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className={cn(COLLAPSIBLE_CONTENT_MOTION, contentClassName)}>
          {children}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

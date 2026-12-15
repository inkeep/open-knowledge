'use client';

import { Separator as SeparatorPrimitive } from '@base-ui/react/separator';
import { cn } from '@/lib/utils';
import { SEPARATOR_LINE_CLASSES } from './separator-line';

type SeparatorStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Separator({
  className,
  orientation = 'horizontal',
  decorative = true,
  ...props
}: SeparatorStyleProps<SeparatorPrimitive.Props> & { decorative?: boolean }) {
  return (
    <SeparatorPrimitive
      data-slot="separator"
      orientation={orientation}
      className={cn(
        'shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch',
        SEPARATOR_LINE_CLASSES,
        className,
      )}
      {...(decorative ? { role: 'none', 'aria-orientation': undefined } : null)}
      {...props}
    />
  );
}

export { Separator };

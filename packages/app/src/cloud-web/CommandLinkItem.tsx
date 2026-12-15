import type { ComponentProps } from 'react';
import { CommandItem } from '@/components/ui/command';
import { isPlainActivation } from './brain-switch';

export function CommandLinkItem({
  href,
  children,
  ...props
}: Omit<ComponentProps<typeof CommandItem>, 'asChild' | 'onClickCapture'> & { href: string }) {
  return (
    <CommandItem
      {...props}
      asChild
      onClickCapture={(event) => {
        if (isPlainActivation(event)) event.preventDefault();
        else event.stopPropagation();
      }}
    >
      <a href={href} tabIndex={-1}>
        {children}
      </a>
    </CommandItem>
  );
}

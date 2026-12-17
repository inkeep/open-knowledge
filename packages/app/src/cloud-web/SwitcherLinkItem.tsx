import type { ComponentProps } from 'react';
import { DropdownMenuLinkItem } from '@/components/ui/base-dropdown-menu';
import { isPlainActivation } from './brain-switch';

export function SwitcherLinkItem({
  onChoose,
  ...props
}: Omit<
  ComponentProps<typeof DropdownMenuLinkItem>,
  'onClick' | 'closeOnClick' | 'render' | 'size'
> & {
  href: string;
  onChoose: () => void;
}) {
  return (
    <DropdownMenuLinkItem
      size="list"
      {...props}
      onClick={(event) => {
        if (!isPlainActivation(event)) return;
        event.preventDefault();
        onChoose();
      }}
    />
  );
}

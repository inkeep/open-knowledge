import { Menu } from '@base-ui/react/menu';
import { Menubar as MenubarPrimitive } from '@base-ui/react/menubar';
import { CheckIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';
import {
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSubTrigger,
} from './base-dropdown-menu';
import { MENU_ITEM_CLASS, MENU_POPUP_CLASS } from './menu-surface';

type StyledProps<Props> = Omit<Props, 'className'> & { className?: string };

function Menubar({ className, ...props }: StyledProps<MenubarPrimitive.Props>) {
  return (
    <MenubarPrimitive
      data-slot="menubar"
      className={cn('flex h-8 items-center gap-0.5 rounded-lg border p-[3px]', className)}
      modal={false}
      {...props}
    />
  );
}

function MenubarMenu(props: Menu.Root.Props) {
  return <Menu.Root loopFocus={false} {...props} />;
}

function MenubarTrigger({ className, ...props }: StyledProps<Menu.Trigger.Props>) {
  return (
    <Menu.Trigger
      data-slot="menubar-trigger"
      className={cn(
        'flex items-center rounded-sm px-1.5 py-[2px] text-sm font-medium outline-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50 select-none hover:bg-muted aria-expanded:bg-muted',
        className,
      )}
      {...props}
    />
  );
}

function MenubarContent({
  className,
  side = 'bottom',
  sideOffset = 8,
  alignOffset = -4,
  ...props
}: StyledProps<Menu.Popup.Props> &
  Pick<Menu.Positioner.Props, 'side' | 'sideOffset' | 'alignOffset'>) {
  return (
    <Menu.Portal>
      <Menu.Positioner
        className="isolate z-50 outline-none"
        side={side}
        align="start"
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        collisionPadding={8}
      >
        <Menu.Popup
          data-slot="menubar-content"
          className={cn(MENU_POPUP_CLASS, 'min-w-36 data-closed:animate-none', className)}
          {...props}
        />
      </Menu.Positioner>
    </Menu.Portal>
  );
}

function MenubarItem({ className, ...props }: StyledProps<Menu.Item.Props>) {
  return (
    <Menu.Item
      data-slot="menubar-item"
      className={cn(MENU_ITEM_CLASS, 'data-highlighted:**:text-accent-foreground', className)}
      {...props}
    />
  );
}

function MenubarCheckboxItem({
  className,
  children,
  ...props
}: StyledProps<Menu.CheckboxItem.Props>) {
  return (
    <Menu.CheckboxItem
      data-slot="menubar-checkbox-item"
      className={cn(MENU_ITEM_CLASS, 'ps-7 data-highlighted:**:text-accent-foreground', className)}
      closeOnClick
      {...props}
    >
      <span
        className="pointer-events-none absolute start-1.5 flex size-4 items-center justify-center"
        data-slot="menubar-checkbox-item-indicator"
      >
        <Menu.CheckboxItemIndicator>
          <CheckIcon />
        </Menu.CheckboxItemIndicator>
      </span>
      {children}
    </Menu.CheckboxItem>
  );
}

function MenubarSeparator(props: ComponentProps<typeof DropdownMenuSeparator>) {
  return <DropdownMenuSeparator data-slot="menubar-separator" {...props} />;
}

function MenubarShortcut(props: ComponentProps<typeof DropdownMenuShortcut>) {
  return <DropdownMenuShortcut data-slot="menubar-shortcut" {...props} />;
}

function MenubarSub(props: Menu.SubmenuRoot.Props) {
  return <Menu.SubmenuRoot loopFocus={false} closeParentOnEsc {...props} />;
}

function MenubarSubTrigger(props: ComponentProps<typeof DropdownMenuSubTrigger>) {
  return <DropdownMenuSubTrigger data-slot="menubar-sub-trigger" {...props} />;
}

function MenubarSubContent({ className, ...props }: StyledProps<Menu.Popup.Props>) {
  return (
    <MenubarContent
      data-slot="menubar-sub-content"
      side="inline-end"
      sideOffset={0}
      alignOffset={0}
      className={cn('min-w-32 shadow-lg data-closed:animate-out', className)}
      {...props}
    />
  );
}

export {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
};

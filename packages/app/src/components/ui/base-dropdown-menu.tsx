'use client';

import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { CheckIcon, ChevronRightIcon } from 'lucide-react';
import type * as React from 'react';
import { use } from 'react';

import { useParkedOverlayContainer } from '@/lib/activity-park';
import { cn } from '@/lib/utils';
import { LIST_ITEM_CURRENT_CLASSES } from './list-item-states';
import {
  InheritedMenuMarksContext,
  MENU_ITEM_CLASS,
  MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
  MENU_POPUP_CLASS,
  menuMarks,
} from './menu-surface';
import { SEPARATOR_LINE_CLASSES } from './separator-line';

type MenuStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function DropdownMenu({ ...props }: MenuPrimitive.Root.Props) {
  return <MenuPrimitive.Root data-slot="dropdown-menu" {...props} />;
}

function DropdownMenuTrigger({ ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props} />;
}

function DropdownMenuContent({
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  collisionPadding = 8,
  anchor,
  keepMounted,
  container,
  className,
  portalClassName,
  children,
  ...props
}: MenuStyleProps<MenuPrimitive.Popup.Props> &
  Pick<
    MenuPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'side' | 'sideOffset' | 'collisionPadding' | 'anchor'
  > &
  Pick<MenuPrimitive.Portal.Props, 'container'> & {
    keepMounted?: boolean;
    portalClassName?: string;
  }) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  const inheritedMarks = use(InheritedMenuMarksContext);
  return (
    <MenuPrimitive.Portal
      keepMounted={keepMounted}
      container={container ?? parkedOverlayContainer}
      className={cn('relative z-50', portalClassName)}
    >
      <MenuPrimitive.Positioner
        className="isolate z-50 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        anchor={anchor}
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          className={cn(MENU_POPUP_CLASS, className)}
          {...inheritedMarks}
          {...props}
        >
          <InheritedMenuMarksContext value={menuMarks(inheritedMarks, props)}>
            {children}
          </InheritedMenuMarksContext>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />;
}

function DropdownMenuLabel({
  className,
  inset,
  variant = 'default',
  ...props
}: MenuStyleProps<MenuPrimitive.GroupLabel.Props> & {
  inset?: boolean;
  variant?: 'default' | 'section';
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        'px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:ps-7 data-[variant=section]:px-2 data-[variant=section]:py-1.5 data-[variant=section]:font-mono data-[variant=section]:uppercase data-[variant=section]:tracking-wider data-[variant=section]:[[role=group]+[role=group]>&]:mt-2',
        className,
      )}
      {...props}
    />
  );
}

const LIST_ROW_CLASS =
  'data-[size=list]:gap-2 data-[size=list]:rounded-sm data-[size=list]:px-2 data-[size=list]:py-1.5 data-[size=list]:data-highlighted:text-sidebar-hover-foreground data-[size=list]:data-highlighted:[--foreground:var(--sidebar-hover-foreground)] data-[size=list]:data-highlighted:[--muted-foreground:var(--sidebar-hover-muted-foreground)]';

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  size = 'default',
  isCurrent = false,
  ...props
}: MenuStyleProps<MenuPrimitive.Item.Props> & {
  inset?: boolean;
  variant?: 'default' | 'destructive';
  size?: 'default' | 'list';
  isCurrent?: boolean;
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      data-size={size}
      data-current={isCurrent ? 'true' : undefined}
      className={cn(
        MENU_ITEM_CLASS,
        size === 'list' ? LIST_ROW_CLASS : MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
        'data-[variant=destructive]:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive/10 data-[variant=destructive]:data-highlighted:text-destructive dark:data-[variant=destructive]:data-highlighted:bg-destructive/20 data-[variant=destructive]:*:[svg]:text-destructive',
        isCurrent && LIST_ITEM_CURRENT_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuLinkItem({
  className,
  inset,
  size = 'default',
  isCurrent = false,
  ...props
}: MenuStyleProps<MenuPrimitive.LinkItem.Props> & {
  inset?: boolean;
  size?: 'default' | 'list';
  isCurrent?: boolean;
}) {
  return (
    <MenuPrimitive.LinkItem
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-size={size}
      data-current={isCurrent ? 'true' : undefined}
      className={cn(
        MENU_ITEM_CLASS,
        size === 'list' ? LIST_ROW_CLASS : MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
        isCurrent && LIST_ITEM_CURRENT_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuStyleProps<MenuPrimitive.SubmenuTrigger.Props> & { inset?: boolean }) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn(
        MENU_ITEM_CLASS,
        MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
        'data-popup-open:bg-accent data-popup-open:text-accent-foreground',
        className,
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ms-auto text-muted-foreground rtl:rotate-180" />
    </MenuPrimitive.SubmenuTrigger>
  );
}

function DropdownMenuSubContent({
  align = 'start',
  alignOffset = -3,
  side = 'right',
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn('w-auto min-w-[96px] shadow-lg', className)}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  inset,
  ...props
}: MenuStyleProps<MenuPrimitive.CheckboxItem.Props> & { inset?: boolean }) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn(MENU_ITEM_CLASS, MENU_ITEM_HIGHLIGHTED_TEXT_CLASS, 'pe-8', className)}
      {...props}
    >
      <span
        className="pointer-events-none absolute end-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  );
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return <MenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props} />;
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuStyleProps<MenuPrimitive.RadioItem.Props> & { inset?: boolean }) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn(MENU_ITEM_CLASS, MENU_ITEM_HIGHLIGHTED_TEXT_CLASS, 'pe-8', className)}
      {...props}
    >
      <span
        className="pointer-events-none absolute end-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  );
}

function DropdownMenuSeparator({
  className,
  ...props
}: MenuStyleProps<MenuPrimitive.Separator.Props>) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn('-mx-1 my-1 h-px bg-border', SEPARATOR_LINE_CLASSES, className)}
      {...props}
    />
  );
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn('ms-auto text-xs tracking-widest text-muted-foreground', className)}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
};

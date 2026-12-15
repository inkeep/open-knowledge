'use client';

import { ContextMenu as ContextMenuPrimitive } from '@base-ui/react/context-menu';
import { CheckIcon, ChevronRightIcon } from 'lucide-react';
import type * as React from 'react';
import { createContext, use, useRef } from 'react';

import { useParkedOverlayContainer } from '@/lib/activity-park';
import { cn } from '@/lib/utils';
import {
  InheritedMenuMarksContext,
  MENU_ITEM_CLASS,
  MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
  MENU_POPUP_CLASS,
  menuMarks,
} from './menu-surface';
import { SEPARATOR_LINE_CLASSES } from './separator-line';

type MenuStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

const CONTEXT_MENU_POPUP_CLASS = cn(MENU_POPUP_CLASS, 'min-w-36');

interface OpenIntent {
  noteInput(fromKeyboard: boolean): void;
  focusFirstItemAfterKeyboardOpen(positioner: HTMLDivElement | null): void;
}

const OpenIntentContext = createContext<OpenIntent | null>(null);

function ContextMenu({ ...props }: ContextMenuPrimitive.Root.Props) {
  const lastInputFromKeyboard = useRef(false);
  const intent: OpenIntent = {
    noteInput(fromKeyboard) {
      lastInputFromKeyboard.current = fromKeyboard;
    },
    focusFirstItemAfterKeyboardOpen(positioner) {
      if (positioner === null || !lastInputFromKeyboard.current) return;
      lastInputFromKeyboard.current = false;
      positioner.querySelector<HTMLElement>('[role^="menuitem"]:not([data-disabled])')?.focus();
    },
  };
  return (
    <OpenIntentContext value={intent}>
      <ContextMenuPrimitive.Root data-slot="context-menu" {...props} />
    </OpenIntentContext>
  );
}

function ContextMenuPortal({ ...props }: ContextMenuPrimitive.Portal.Props) {
  return <ContextMenuPrimitive.Portal data-slot="context-menu-portal" {...props} />;
}

function ContextMenuTrigger({
  className,
  onContextMenu,
  onKeyDownCapture,
  onPointerDownCapture,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.Trigger.Props>) {
  const intent = use(OpenIntentContext);
  return (
    <ContextMenuPrimitive.Trigger
      data-slot="context-menu-trigger"
      className={cn('select-none', className)}
      onKeyDownCapture={(event) => {
        intent?.noteInput(true);
        onKeyDownCapture?.(event);
      }}
      onPointerDownCapture={(event) => {
        intent?.noteInput(false);
        onPointerDownCapture?.(event);
      }}
      onContextMenu={(event) => {
        onContextMenu?.(event);
        if (event.defaultPrevented) event.preventBaseUIHandler();
      }}
      {...props}
    />
  );
}

function ContextMenuContent({
  align = 'start',
  alignOffset,
  side = 'inline-end',
  sideOffset = 2,
  collisionPadding = 8,
  className,
  children,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.Popup.Props> &
  Pick<
    ContextMenuPrimitive.Positioner.Props,
    'align' | 'alignOffset' | 'side' | 'sideOffset' | 'collisionPadding'
  >) {
  const parkedOverlayContainer = useParkedOverlayContainer();
  const inheritedMarks = use(InheritedMenuMarksContext);
  const intent = use(OpenIntentContext);
  return (
    <ContextMenuPrimitive.Portal container={parkedOverlayContainer} className="relative z-50">
      <ContextMenuPrimitive.Positioner
        ref={intent?.focusFirstItemAfterKeyboardOpen}
        className="isolate z-50 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
      >
        <ContextMenuPrimitive.Popup
          data-slot="context-menu-content"
          className={cn(CONTEXT_MENU_POPUP_CLASS, className)}
          {...inheritedMarks}
          {...props}
        >
          <InheritedMenuMarksContext value={menuMarks(inheritedMarks, props)}>
            {children}
          </InheritedMenuMarksContext>
        </ContextMenuPrimitive.Popup>
      </ContextMenuPrimitive.Positioner>
    </ContextMenuPrimitive.Portal>
  );
}

function ContextMenuGroup({ ...props }: ContextMenuPrimitive.Group.Props) {
  return <ContextMenuPrimitive.Group data-slot="context-menu-group" {...props} />;
}

function ContextMenuLabel({
  className,
  inset,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.GroupLabel.Props> & { inset?: boolean }) {
  return (
    <ContextMenuPrimitive.GroupLabel
      data-slot="context-menu-label"
      data-inset={inset}
      className={cn(
        'px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:ps-7',
        className,
      )}
      {...props}
    />
  );
}

function ContextMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: MenuStyleProps<ContextMenuPrimitive.Item.Props> & {
  inset?: boolean;
  variant?: 'default' | 'destructive';
}) {
  return (
    <ContextMenuPrimitive.Item
      data-slot="context-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn(
        MENU_ITEM_CLASS,
        MENU_ITEM_HIGHLIGHTED_TEXT_CLASS,
        'group/context-menu-item data-[variant=destructive]:text-destructive data-[variant=destructive]:data-highlighted:bg-destructive/10 data-[variant=destructive]:data-highlighted:text-destructive dark:data-[variant=destructive]:data-highlighted:bg-destructive/20 data-[variant=destructive]:*:[svg]:text-destructive',
        className,
      )}
      {...props}
    />
  );
}

function ContextMenuSub({ ...props }: ContextMenuPrimitive.SubmenuRoot.Props) {
  return <ContextMenuPrimitive.SubmenuRoot data-slot="context-menu-sub" {...props} />;
}

function ContextMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.SubmenuTrigger.Props> & { inset?: boolean }) {
  return (
    <ContextMenuPrimitive.SubmenuTrigger
      data-slot="context-menu-sub-trigger"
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
      <ChevronRightIcon className="ms-auto rtl:rotate-180" />
    </ContextMenuPrimitive.SubmenuTrigger>
  );
}

function ContextMenuSubContent({
  side = 'inline-end',
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof ContextMenuContent>) {
  return (
    <ContextMenuContent
      data-slot="context-menu-sub-content"
      className={cn('min-w-32 border shadow-lg ring-0', className)}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function ContextMenuCheckboxItem({
  className,
  children,
  inset,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.CheckboxItem.Props> & { inset?: boolean }) {
  return (
    <ContextMenuPrimitive.CheckboxItem
      data-slot="context-menu-checkbox-item"
      data-inset={inset}
      className={cn(MENU_ITEM_CLASS, MENU_ITEM_HIGHLIGHTED_TEXT_CLASS, 'pe-8', className)}
      {...props}
    >
      <span
        className="pointer-events-none absolute end-2 flex items-center justify-center"
        data-slot="context-menu-checkbox-item-indicator"
      >
        <ContextMenuPrimitive.CheckboxItemIndicator>
          <CheckIcon />
        </ContextMenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  );
}

function ContextMenuRadioGroup({ ...props }: ContextMenuPrimitive.RadioGroup.Props) {
  return <ContextMenuPrimitive.RadioGroup data-slot="context-menu-radio-group" {...props} />;
}

function ContextMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.RadioItem.Props> & { inset?: boolean }) {
  return (
    <ContextMenuPrimitive.RadioItem
      data-slot="context-menu-radio-item"
      data-inset={inset}
      className={cn(MENU_ITEM_CLASS, MENU_ITEM_HIGHLIGHTED_TEXT_CLASS, 'pe-8', className)}
      {...props}
    >
      <span
        className="pointer-events-none absolute end-2 flex items-center justify-center"
        data-slot="context-menu-radio-item-indicator"
      >
        <ContextMenuPrimitive.RadioItemIndicator>
          <CheckIcon />
        </ContextMenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
}

function ContextMenuSeparator({
  className,
  ...props
}: MenuStyleProps<ContextMenuPrimitive.Separator.Props>) {
  return (
    <ContextMenuPrimitive.Separator
      data-slot="context-menu-separator"
      className={cn('-mx-1 my-1 h-px bg-border', SEPARATOR_LINE_CLASSES, className)}
      {...props}
    />
  );
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="context-menu-shortcut"
      className={cn(
        'ms-auto text-xs tracking-widest text-muted-foreground group-data-highlighted/context-menu-item:text-accent-foreground',
        className,
      )}
      {...props}
    />
  );
}

export {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuPortal,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
};

import { createContext } from 'react';
import { cn } from '@/lib/utils';
import { LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';
import { SURFACE_EDGE_CLASSES } from './surface-edge';

export const MENU_ITEM_CLASS = cn(
  "relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-none pointer-coarse:min-h-11 focus-visible:outline-hidden select-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-inset:ps-7 data-disabled:pointer-events-none data-disabled:opacity-50 data-disabled:data-highlighted:opacity-100 data-disabled:data-highlighted:text-accent-foreground/50 data-disabled:data-highlighted:**:text-accent-foreground/50 data-disabled:data-highlighted:data-[variant=destructive]:text-destructive/50 data-disabled:data-highlighted:data-[variant=destructive]:**:text-destructive/50 forced-colors:data-disabled:item-highlighted:text-[color-mix(in_srgb,HighlightText_50%,Highlight)]! forced-colors:data-disabled:item-highlighted:**:text-[color-mix(in_srgb,HighlightText_50%,Highlight)]! [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  LIST_ITEM_HIGHLIGHT_CLASSES,
);

export const MENU_ITEM_HIGHLIGHTED_TEXT_CLASS =
  'not-data-disabled:not-data-[variant=destructive]:data-highlighted:**:text-accent-foreground';

export const MENU_POPUP_CLASS = cn(
  'subtle-scrollbar z-50 max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95 motion-reduce:data-open:animate-none motion-reduce:data-closed:animate-none motion-reduce:duration-0',
  SURFACE_EDGE_CLASSES,
);

export type MenuMarks = Readonly<Record<`data-${string}`, unknown>>;

export const InheritedMenuMarksContext = createContext<MenuMarks>({});

export function menuMarks(inherited: MenuMarks, props: object): MenuMarks {
  const own = Object.entries(props).filter(
    ([key]) => key.startsWith('data-') && key !== 'data-slot' && key !== 'data-testid',
  );
  return { ...inherited, ...Object.fromEntries(own) };
}

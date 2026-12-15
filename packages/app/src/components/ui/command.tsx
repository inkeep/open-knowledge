import { Command as CommandPrimitive } from 'cmdk';
import { SearchIcon } from 'lucide-react';
import {
  type ComponentProps,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
} from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/base-dialog';
import { useDialogFocusReturn } from '@/lib/focus-return';
import { cn } from '@/lib/utils';
import { LIST_ITEM_CURRENT_CLASSES, LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';
import { SEPARATOR_LINE_CLASSES } from './separator-line';

function Command({ className, ...props }: ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn(
        'flex h-full w-full flex-col overflow-hidden rounded-md bg-popover text-popover-foreground',
        className,
      )}
      {...props}
    />
  );
}

interface CommandDialogProps extends Omit<ComponentProps<typeof Dialog>, 'children'> {
  title?: string;
  description?: string;
  className?: string;
  showCloseButton?: boolean;
  commandProps?: ComponentProps<typeof CommandPrimitive>;
  contentAttributes?: Record<`data-${string}`, string>;
  children?: ReactNode;
}

function CommandDialog({
  title = 'Command Palette',
  description = 'Search for a command to run',
  children,
  className,
  showCloseButton = true,
  commandProps,
  contentAttributes,
  ...props
}: CommandDialogProps) {
  const { className: commandClassName, ...restCommandProps } = commandProps ?? {};
  const popupRef = useRef<HTMLDivElement | null>(null);
  const focusReturn = useDialogFocusReturn(props.open, popupRef);
  return (
    <Dialog {...props}>
      <DialogContent
        ref={popupRef}
        className={cn('top-[12vh] translate-y-0 overflow-hidden p-0', className)}
        showCloseButton={showCloseButton}
        initialFocus={(openType) => {
          focusReturn.remember();
          if (openType === 'touch') return true;
          return popupRef.current?.querySelector<HTMLElement>('[cmdk-input]') ?? true;
        }}
        finalFocus={() => focusReturn.restore()}
        {...contentAttributes}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">{description}</DialogDescription>
        <Command
          className={cn(
            showCloseButton && '[&_[data-slot=command-input-wrapper]]:pr-11',
            '[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]]:px-2 [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5',
            commandClassName,
          )}
          {...restCommandProps}
        >
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  );
}

function CommandInput({
  className,
  leading,
  ...props
}: ComponentProps<typeof CommandPrimitive.Input> & { leading?: ReactNode }) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex flex-wrap items-center gap-x-2 border-b px-3"
    >
      <SearchIcon className="size-4 shrink-0 opacity-50" />
      {leading}
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          'flex w-full min-w-32 flex-1 rounded-md bg-transparent py-3 text-sm pointer-coarse:text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
          className,
        )}
        {...props}
      />
    </div>
  );
}

function CommandList({ className, ...props }: ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        'subtle-scrollbar max-h-[300px] scroll-py-1 overflow-y-auto overflow-x-hidden',
        className,
      )}
      {...props}
    />
  );
}

function CommandEmpty(props: ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className="py-6 text-center text-sm"
      {...props}
    />
  );
}

function CommandGroup({ className, ...props }: ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        'overflow-hidden p-1 text-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:uppercase **:[[cmdk-group-heading]]:tracking-wider',
        className,
      )}
      {...props}
    />
  );
}

function CommandSeparator({
  className,
  ...props
}: ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      data-slot="command-separator"
      className={cn('-mx-1 h-px bg-border', SEPARATOR_LINE_CLASSES, className)}
      {...props}
    />
  );
}

function CommandItem({
  className,
  isCurrent = false,
  ...props
}: ComponentProps<typeof CommandPrimitive.Item> & { isCurrent?: boolean }) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      data-current={isCurrent ? 'true' : undefined}
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none pointer-coarse:min-h-11 data-disabled:pointer-events-none data-disabled:opacity-50 data-[selected=true]:bg-accent data-[selected=true]:text-sidebar-hover-foreground data-[selected=true]:[--foreground:var(--sidebar-hover-foreground)] data-[selected=true]:[--muted-foreground:var(--sidebar-hover-muted-foreground)] [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 [&_svg:not([class*='text-'])]:text-muted-foreground",
        isCurrent && LIST_ITEM_CURRENT_CLASSES,
        LIST_ITEM_HIGHLIGHT_CLASSES,
        className,
      )}
      {...props}
    />
  );
}

function CommandShortcut({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn(
        'ml-auto text-muted-foreground text-xs tracking-widest max-sm:pointer-coarse:hidden',
        className,
      )}
      {...props}
    />
  );
}

function useSelectFirstItemOn(listRef: RefObject<HTMLElement | null>, key: unknown) {
  const handledKeyRef = useRef<{ key: unknown } | null>(null);
  useLayoutEffect(() => {
    const previous = handledKeyRef.current;
    if (previous && Object.is(previous.key, key)) return;
    handledKeyRef.current = { key };
    if (previous === null) return;
    listRef.current?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  });
}

export {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
  useSelectFirstItemOn,
};
